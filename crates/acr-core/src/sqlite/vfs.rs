use std::cell::{Cell, UnsafeCell};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString, OsStr, OsString};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use sqlx::sqlite::SqliteConnectOptions;
use sqlx::SqliteConnection;

use crate::artifact_fs::{checked_db_handle, FileIdentity, PinnedDbSource};
use crate::error::{CoreError, CoreResult};

use super::{sidecar_name, sqlite_sidecar_identities, DiskWriterLease};

const OK: c_int = 0;
const NOTFOUND: c_int = 12;
const CANTOPEN: c_int = 14;
const IOERR_DELETE: c_int = 10 | (10 << 8);
const IOERR_ACCESS: c_int = 10 | (13 << 8);
const IOERR_SHMMAP: c_int = 10 | (21 << 8);
const IOERR_DELETE_NOENT: c_int = 10 | (23 << 8);

// SQLx links the bundled SQLite library. These are the public ABI structures and
// entry points from sqlite3.h. The small native file prefixes below are specific
// to the bundled unix and win32 VFS implementations.
type Syscall = Option<unsafe extern "C" fn()>;

#[repr(C)]
#[derive(Clone, Copy)]
struct Vfs {
    version: c_int,
    file_size: c_int,
    path_size: c_int,
    next: *mut Vfs,
    name: *const c_char,
    app_data: *mut c_void,
    open:
        unsafe extern "C" fn(*mut Vfs, *const c_char, *mut NativeFile, c_int, *mut c_int) -> c_int,
    delete: unsafe extern "C" fn(*mut Vfs, *const c_char, c_int) -> c_int,
    access: unsafe extern "C" fn(*mut Vfs, *const c_char, c_int, *mut c_int) -> c_int,
    full_path: unsafe extern "C" fn(*mut Vfs, *const c_char, c_int, *mut c_char) -> c_int,
    dl_open: Option<unsafe extern "C" fn(*mut Vfs, *const c_char) -> *mut c_void>,
    dl_error: Option<unsafe extern "C" fn(*mut Vfs, c_int, *mut c_char)>,
    dl_sym: Option<unsafe extern "C" fn(*mut Vfs, *mut c_void, *const c_char) -> Syscall>,
    dl_close: Option<unsafe extern "C" fn(*mut Vfs, *mut c_void)>,
    randomness: unsafe extern "C" fn(*mut Vfs, c_int, *mut c_char) -> c_int,
    sleep: unsafe extern "C" fn(*mut Vfs, c_int) -> c_int,
    current_time: Option<unsafe extern "C" fn(*mut Vfs, *mut f64) -> c_int>,
    last_error: Option<unsafe extern "C" fn(*mut Vfs, c_int, *mut c_char) -> c_int>,
    current_time_64: Option<unsafe extern "C" fn(*mut Vfs, *mut i64) -> c_int>,
    set_syscall: Option<unsafe extern "C" fn(*mut Vfs, *const c_char, Syscall) -> c_int>,
    get_syscall: Option<unsafe extern "C" fn(*mut Vfs, *const c_char) -> Syscall>,
    next_syscall: Option<unsafe extern "C" fn(*mut Vfs, *const c_char) -> *const c_char>,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct IoMethods {
    version: c_int,
    close: unsafe extern "C" fn(*mut NativeFile) -> c_int,
    read: unsafe extern "C" fn(*mut NativeFile, *mut c_void, c_int, i64) -> c_int,
    write: unsafe extern "C" fn(*mut NativeFile, *const c_void, c_int, i64) -> c_int,
    truncate: unsafe extern "C" fn(*mut NativeFile, i64) -> c_int,
    sync: unsafe extern "C" fn(*mut NativeFile, c_int) -> c_int,
    file_size: unsafe extern "C" fn(*mut NativeFile, *mut i64) -> c_int,
    lock: unsafe extern "C" fn(*mut NativeFile, c_int) -> c_int,
    unlock: unsafe extern "C" fn(*mut NativeFile, c_int) -> c_int,
    reserved_lock: unsafe extern "C" fn(*mut NativeFile, *mut c_int) -> c_int,
    file_control: unsafe extern "C" fn(*mut NativeFile, c_int, *mut c_void) -> c_int,
    sector_size: unsafe extern "C" fn(*mut NativeFile) -> c_int,
    characteristics: unsafe extern "C" fn(*mut NativeFile) -> c_int,
    shm_map: Option<ShmMap>,
    shm_lock: Option<unsafe extern "C" fn(*mut NativeFile, c_int, c_int, c_int) -> c_int>,
    shm_barrier: Option<unsafe extern "C" fn(*mut NativeFile)>,
    shm_unmap: Option<unsafe extern "C" fn(*mut NativeFile, c_int) -> c_int>,
    fetch: Option<unsafe extern "C" fn(*mut NativeFile, i64, c_int, *mut *mut c_void) -> c_int>,
    unfetch: Option<unsafe extern "C" fn(*mut NativeFile, i64, *mut c_void) -> c_int>,
}

type ShmMap = unsafe extern "C" fn(*mut NativeFile, c_int, c_int, c_int, *mut *mut c_void) -> c_int;

#[cfg(unix)]
#[repr(C)]
struct NativeFile {
    methods: *const IoMethods,
    vfs: *mut Vfs,
    inode: *mut c_void,
    handle: c_int,
    lock: u8,
    control: u16,
    last_errno: c_int,
    locking_context: *mut c_void,
    unused_fd: *mut c_void,
    path: *const c_char,
    shm: *const *const NativeShm,
}

#[cfg(windows)]
#[repr(C)]
struct NativeFile {
    methods: *const IoMethods,
    vfs: *mut Vfs,
    handle: isize,
    lock: u8,
    shared_lock_byte: i16,
    control: u8,
    last_error: u32,
    shm: *const *const NativeShm,
}

#[repr(C)]
struct NativeShm {
    #[cfg(unix)]
    inode: *mut c_void,
    mutex: *mut c_void,
    name: *const c_char,
    #[cfg(unix)]
    handle: c_int,
    #[cfg(windows)]
    file: NativeFile,
}

impl NativeFile {
    fn handle(&self) -> isize {
        #[cfg(unix)]
        return self.handle as isize;
        #[cfg(windows)]
        return self.handle;
    }

    unsafe fn shm_handle(&self) -> Option<isize> {
        let node = self.shm.as_ref()?.as_ref()?;
        #[cfg(unix)]
        return Some(node.handle as isize);
        #[cfg(windows)]
        return Some(node.file.handle);
    }
}

extern "C" {
    fn sqlite3_vfs_find(name: *const c_char) -> *mut Vfs;
    fn sqlite3_vfs_register(vfs: *mut Vfs, make_default: c_int) -> c_int;
    fn sqlite3_sourceid() -> *const c_char;
    fn sqlite3_file_control(
        db: *mut c_void,
        name: *const c_char,
        op: c_int,
        arg: *mut c_void,
    ) -> c_int;

}

pub(super) async fn file_handle(
    conn: &mut SqliteConnection,
    journal: bool,
) -> CoreResult<Option<isize>> {
    let mut locked = conn.lock_handle().await.map_err(sqlite_error)?;
    let mut file: *mut NativeFile = ptr::null_mut();
    let rc = unsafe {
        sqlite3_file_control(
            locked.as_raw_handle().as_ptr().cast(),
            c"main".as_ptr(),
            if journal { 28 } else { 7 }, // JOURNAL_POINTER / FILE_POINTER
            (&mut file as *mut *mut NativeFile).cast(),
        )
    };
    if rc != OK && rc != NOTFOUND {
        return Err(vfs_error(format!(
            "SQLite VFS handle lookup failed (rc={rc})"
        )));
    }
    Ok(unsafe { file.as_ref() }
        .filter(|file| !file.methods.is_null())
        .map(NativeFile::handle))
}

fn sqlite_error(err: sqlx::Error) -> CoreError {
    vfs_error(err.to_string())
}

fn vfs_error(message: impl Into<String>) -> CoreError {
    CoreError::Storage(message.into())
}

#[derive(Clone, Copy)]
pub(super) enum VfsMode {
    Reader,
    Writer,
    Checkpoint,
}

type Entries = HashMap<CString, (Weak<GuardedVfs>, usize)>;

#[repr(C)]
struct Registry {
    // SQLite owns the registry link (next). The VFS stays registered for the
    // process lifetime, including while cancelled SQLx workers finish opening.
    api: UnsafeCell<Vfs>,
    native: *mut Vfs,
    entries: Mutex<Entries>,
}

// SQLite owns changes to the VFS link. Rust callers only use the callbacks,
// the immutable native VFS pointer and the mutex-protected path bindings.
unsafe impl Send for Registry {}
unsafe impl Sync for Registry {}

impl Registry {
    fn new(native: *mut Vfs, name: &'static CStr) -> Result<&'static Self, String> {
        let mut api = unsafe { *native };
        api.next = ptr::null_mut();
        api.name = name.as_ptr();
        api.open = open;
        api.delete = delete;
        api.access = access;
        api.full_path = full_path;
        api.set_syscall = None;
        api.get_syscall = None;
        api.next_syscall = None;
        let registry = Box::new(Self {
            api: UnsafeCell::new(api),
            native,
            entries: Mutex::new(HashMap::new()),
        });
        let rc = unsafe { sqlite3_vfs_register(registry.api.get(), 0) };
        if rc != OK {
            return Err(format!("registering guarded SQLite VFS failed (rc={rc})"));
        }
        Ok(Box::leak(registry))
    }

    fn entries(&self) -> std::sync::MutexGuard<'_, Entries> {
        self.entries.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn lookup(&self, path: &CStr) -> Option<(Arc<GuardedVfs>, usize)> {
        let entries = self.entries();
        let (guard, entry) = entries.get(path)?;
        Some((guard.upgrade()?, *entry))
    }
}

pub(super) struct GuardedVfs {
    registry: &'static Registry,
    mode: VfsMode,
    paths: [CString; 4],
    names: [OsString; 4],
    source: PinnedDbSource,
    sidecars: Mutex<[Option<FileIdentity>; 3]>,
    _lease: Option<Arc<DiskWriterLease>>,
    #[cfg(unix)]
    active_files: super::unix_files::ActiveSqliteFiles,
}

impl GuardedVfs {
    pub(super) fn register(
        source: &PinnedDbSource,
        mode: VfsMode,
        lease: Option<Arc<DiskWriterLease>>,
    ) -> CoreResult<Arc<Self>> {
        source.verify_path()?;
        let sidecars = sqlite_sidecar_identities(source)?;
        let registry = registries()?[mode as usize];
        let db_path = source
            .path
            .to_str()
            .ok_or_else(|| vfs_error("SQLite path is not UTF-8"))?;
        let make_path = |suffix: &str| {
            CString::new(format!("{db_path}{suffix}"))
                .map_err(|_| vfs_error("SQLite path contains NUL"))
        };
        let paths = [
            make_path("")?,
            make_path("-wal")?,
            make_path("-shm")?,
            make_path("-journal")?,
        ];
        let names = ["", "-wal", "-shm", "-journal"].map(|suffix| sidecar_name(source, suffix));
        if paths
            .iter()
            .any(|path| path.as_bytes().len() >= unsafe { (*registry.native).path_size } as usize)
        {
            return Err(vfs_error("SQLite path exceeds VFS path limit"));
        }
        let pinned = source.try_clone()?;
        let mut entries = registry.entries();
        if let Some((guard, 0)) = entries.get(paths[0].as_c_str()) {
            if let Some(guard) = guard.upgrade() {
                drop(entries);
                if matches!(mode, VfsMode::Reader)
                    && guard.source.parent_id == source.parent_id
                    && guard.source.file_id == source.file_id
                {
                    return Ok(guard);
                }
                return Err(vfs_error("SQLite path already has a different VFS pin"));
            }
        }
        if paths.iter().any(|path| {
            entries
                .get(path)
                .is_some_and(|(guard, _)| guard.strong_count() != 0)
        }) {
            return Err(vfs_error(
                "SQLite VFS path overlaps another pinned database or sidecar",
            ));
        }
        #[cfg(unix)]
        let active_files = {
            let files = super::unix_files::ActiveSqliteFiles::default();
            files.track(source.file_id);
            if let Some(shm) = sidecars[1] {
                files.track(shm);
            }
            files
        };
        let guard = Arc::new(Self {
            registry,
            mode,
            paths,
            names,
            source: pinned,
            sidecars: Mutex::new(sidecars),
            _lease: lease,
            #[cfg(unix)]
            active_files,
        });
        let weak = Arc::downgrade(&guard);
        for (entry, path) in guard.paths.iter().enumerate() {
            entries.insert(path.clone(), (weak.clone(), entry));
        }
        Ok(guard)
    }

    pub(super) fn options(&self) -> SqliteConnectOptions {
        let name = unsafe { CStr::from_ptr((*self.registry.api.get()).name) };
        SqliteConnectOptions::new()
            .filename(&self.source.path)
            .vfs(name.to_str().unwrap().to_owned())
    }

    pub(super) fn path(&self) -> &std::path::Path {
        &self.source.path
    }

    fn forbids_rollback(&self) -> bool {
        matches!(self.mode, VfsMode::Checkpoint)
    }

    fn sidecars(&self) -> std::sync::MutexGuard<'_, [Option<FileIdentity>; 3]> {
        self.sidecars.lock().unwrap_or_else(|err| err.into_inner())
    }

    pub(super) fn matches_sidecars(&self, expected: [Option<FileIdentity>; 3]) -> bool {
        *self.sidecars() == expected
    }

    fn bind_sidecar(
        &self,
        entry: usize,
        current: Option<FileIdentity>,
        created_here: bool,
    ) -> CoreResult<()> {
        let mut sidecars = self.sidecars();
        let expected = &mut sidecars[entry - 1];
        if *expected != current
            && (expected.is_some() || (self.forbids_rollback() && !created_here))
        {
            return Err(vfs_error(format!(
                "SQLite sidecar {} changed after pinning",
                self.names[entry].to_string_lossy()
            )));
        }
        *expected = current;
        Ok(())
    }

    fn sample(&self, entry: usize) -> CoreResult<Option<(FileIdentity, u64)>> {
        let sample = self.source.child_file_sample(&self.names[entry])?;
        if entry == 0 && sample.map(|(id, _)| id) != Some(self.source.file_id) {
            return Err(vfs_error(
                "SQLite main file no longer matches its pinned identity",
            ));
        }
        if entry == 3 && self.forbids_rollback() && sample.is_some_and(|(_, bytes)| bytes != 0) {
            return Err(vfs_error(
                "SQLite rollback journal requires recovery before checkpoint",
            ));
        }
        if entry != 0 {
            self.bind_sidecar(entry, sample.map(|(id, _)| id), false)?;
        }
        Ok(sample)
    }
}

impl Drop for GuardedVfs {
    fn drop(&mut self) {
        let mut entries = self.registry.entries();
        for path in &self.paths {
            if entries
                .get(path)
                .is_some_and(|(guard, _)| ptr::eq(guard.as_ptr(), self))
            {
                entries.remove(path);
            }
        }
    }
}

static REGISTRIES: OnceLock<Result<[&'static Registry; 3], String>> = OnceLock::new();

fn registries() -> CoreResult<&'static [&'static Registry; 3]> {
    REGISTRIES
        .get()
        .ok_or_else(|| vfs_error("guarded SQLite VFS was not initialized at startup"))?
        .as_ref()
        .map_err(|err| vfs_error(err.clone()))
}

// The native VFS syscall table is shared with unguarded SQLite users. Install
// the dispatchers before application threads can execute native VFS callbacks.
extern "C" fn initialize_vfs() {
    REGISTRIES.get_or_init(|| unsafe {
            // The native file prefixes used below are private to the bundled
            // SQLite revision. Refuse a different revision before any cast.
            if CStr::from_ptr(sqlite3_sourceid()) !=
                c"2024-05-23 13:25:27 96c92aba00c8375bc32fafcdf12429c58bd8aabfcadab6683e35bbb9cdebf19e"
            {
                return Err("guarded VFS requires the locked SQLite source revision".into());
            }
            #[cfg(unix)]
            let name = c"unix";
            #[cfg(windows)]
            let name = c"win32";
            let native = sqlite3_vfs_find(name.as_ptr());
            if native.is_null() || (*native).version != 3 {
                return Err("bundled SQLite native VFS is unavailable".into());
            }
            sys::install(native)?;
            Ok([
                Registry::new(native, c"acr-reader")?,
                Registry::new(native, c"acr-writer")?,
                Registry::new(native, c"acr-checkpoint")?,
            ])
    });
}

#[used]
#[cfg_attr(windows, link_section = ".CRT$XCU")]
#[cfg_attr(target_vendor = "apple", link_section = "__DATA,__mod_init_func")]
#[cfg_attr(all(unix, not(target_vendor = "apple")), link_section = ".init_array")]
static INITIALIZE_VFS: extern "C" fn() = initialize_vfs;

unsafe fn install_syscall(
    native: *mut Vfs,
    name: &CStr,
    replacement: Syscall,
) -> Result<(), String> {
    let get = (*native)
        .get_syscall
        .ok_or("SQLite VFS has no syscall lookup")?;
    let set = (*native)
        .set_syscall
        .ok_or("SQLite VFS has no syscall adapter")?;
    if get(native, name.as_ptr()).is_none() || set(native, name.as_ptr(), replacement) != OK {
        return Err(format!(
            "SQLite native syscall {} is unavailable",
            name.to_string_lossy()
        ));
    }
    Ok(())
}

// Native xOpen and xShmMap retain SQLite's locking, file reuse, and mmap protocol.
// Their OS calls are redirected only on the invoking thread and only for the
// particular entry being opened. The rest of the process keeps normal VFS I/O.
struct Scope<'a> {
    vfs: &'a GuardedVfs,
    entry: usize,
    expected: Cell<Option<FileIdentity>>,
    main_handle: Option<isize>,
    denied: Cell<bool>,
}

thread_local! {
    static ACTIVE: Cell<*const Scope<'static>> = const { Cell::new(ptr::null()) };
}

impl<'a> Scope<'a> {
    fn new(vfs: &'a GuardedVfs, entry: usize, main_handle: Option<isize>) -> CoreResult<Self> {
        if entry != 0 {
            vfs.sample(0)?;
        } else if vfs.forbids_rollback() {
            vfs.sample(3)?;
        }
        Ok(Self {
            vfs,
            entry,
            main_handle,
            expected: Cell::new(vfs.sample(entry)?.map(|(id, _)| id)),
            denied: Cell::new(false),
        })
    }

    fn run<T>(&self, call: impl FnOnce() -> T) -> T {
        struct Restore(*const Scope<'static>);
        impl Drop for Restore {
            fn drop(&mut self) {
                ACTIVE.set(self.0);
            }
        }
        let _restore = Restore(ACTIVE.replace((self as *const Scope<'_>).cast()));
        call()
    }

    fn name(&self) -> &OsStr {
        &self.vfs.names[self.entry]
    }

    fn verify(&self, handle: isize) -> bool {
        self.verify_handle(handle, false)
    }

    fn verify_open(&self, handle: isize) -> bool {
        // The syscall can supply a new identity only after exclusive creation.
        self.verify_handle(handle, true)
    }

    fn verify_handle(&self, handle: isize, opened_here: bool) -> bool {
        if self.denied.get() {
            return false;
        }
        let expected = self.expected.get();
        let valid = checked_db_handle(handle, self.name())
            .and_then(|(id, _)| {
                if expected.is_none() && !opened_here {
                    return Err(vfs_error("SQLite VFS reused an unsampled file"));
                }
                self.vfs.source.verify_child_id(self.name(), id, expected)?;
                if self.entry == 3 && self.vfs.forbids_rollback() {
                    return Err(vfs_error("opening a rollback journal during checkpoint"));
                }
                if self.entry != 0 {
                    self.vfs.bind_sidecar(
                        self.entry,
                        Some(id),
                        opened_here && expected.is_none(),
                    )?;
                }
                #[cfg(unix)]
                if self.entry == 2 {
                    // Register a newly opened SHM inode before SQLite can lock it.
                    self.vfs.active_files.track(id);
                }
                self.expected.set(Some(id));
                Ok(())
            })
            .is_ok();
        self.denied.set(!valid);
        valid
    }

    fn verify_shm_io(&self, raw: isize) -> bool {
        self.main_handle.is_none() || self.main_handle == Some(raw) || self.verify(raw)
    }

    fn delete_entry(&self, sync: bool) -> Result<bool, ()> {
        let removed = sys::delete_entry(self, sync)?;
        if removed {
            let mut sidecars = self.vfs.sidecars();
            let bound = &mut sidecars[self.entry - 1];
            if *bound == self.expected.get() {
                *bound = None;
            }
        }
        Ok(removed)
    }
}

fn active<T>(call: impl FnOnce(Option<&Scope<'_>>) -> T) -> T {
    ACTIVE.with(|active| call(unsafe { active.get().as_ref() }))
}

unsafe extern "C" fn full_path(
    vfs: *mut Vfs,
    path: *const c_char,
    len: c_int,
    out: *mut c_char,
) -> c_int {
    let registry = &*vfs.cast::<Registry>();
    let name = CStr::from_ptr(path);
    if !registry.lookup(name).is_some_and(|(_, entry)| entry == 0) {
        return CANTOPEN;
    }
    // Keep the exact pinned path. The native Unix resolver follows links.
    let bytes = name.to_bytes_with_nul();
    if bytes.len() > len as usize {
        return CANTOPEN;
    }
    ptr::copy_nonoverlapping(path, out, bytes.len());
    OK
}

unsafe extern "C" fn access(
    vfs: *mut Vfs,
    path: *const c_char,
    flags: c_int,
    out: *mut c_int,
) -> c_int {
    let registry = &*vfs.cast::<Registry>();
    let Some((vfs, entry)) = registry.lookup(CStr::from_ptr(path)) else {
        return IOERR_ACCESS;
    };
    match vfs.sample(entry) {
        Ok(sample) => {
            // The Unix VFS treats an empty file as absent for SQLITE_ACCESS_EXISTS.
            // SQLite checks any non-empty journal again when it opens the actual handle.
            *out = c_int::from(sample.is_some_and(|(_, size)| flags != 0 || size != 0));
            OK
        }
        Err(_) => IOERR_ACCESS,
    }
}

unsafe extern "C" fn delete(vfs: *mut Vfs, path: *const c_char, sync: c_int) -> c_int {
    let registry = &*vfs.cast::<Registry>();
    let Some((vfs, entry)) = registry.lookup(CStr::from_ptr(path)) else {
        return IOERR_DELETE;
    };
    let Ok(scope) = Scope::new(&vfs, entry, None) else {
        return IOERR_DELETE;
    };
    if entry == 0 {
        return IOERR_DELETE;
    }
    delete_entry(&scope, sync != 0)
}

fn delete_entry(scope: &Scope<'_>, sync: bool) -> c_int {
    match scope.delete_entry(sync) {
        Ok(true) => OK,
        Ok(false) => IOERR_DELETE_NOENT,
        Err(()) => IOERR_DELETE,
    }
}

#[repr(C)]
struct MainMethods {
    io: IoMethods,
    original: *const IoMethods,
    vfs: Arc<GuardedVfs>,
}

unsafe extern "C" fn open(
    vfs: *mut Vfs,
    path: *const c_char,
    file: *mut NativeFile,
    flags: c_int,
    out: *mut c_int,
) -> c_int {
    const MAIN_DB: c_int = 0x100;
    const MAIN_JOURNAL: c_int = 0x800;
    const SUPER_JOURNAL: c_int = 0x4000;
    const WAL: c_int = 0x80000;
    let registry = &*vfs.cast::<Registry>();
    (*file).methods = ptr::null();
    let Some((vfs, entry)) = (!path.is_null())
        .then(|| registry.lookup(CStr::from_ptr(path)))
        .flatten()
    else {
        if flags & (MAIN_DB | MAIN_JOURNAL | SUPER_JOURNAL | WAL) != 0 {
            return CANTOPEN;
        }
        return ((*registry.native).open)(registry.native, path, file, flags, out);
    };
    if !matches!(
        (entry, flags & (MAIN_DB | MAIN_JOURNAL | WAL)),
        (0, MAIN_DB) | (1, WAL) | (3, MAIN_JOURNAL)
    ) || (entry == 3 && vfs.forbids_rollback())
    {
        return CANTOPEN;
    }
    let Ok(scope) = Scope::new(&vfs, entry, None) else {
        return CANTOPEN;
    };
    let rc = scope.run(|| ((*registry.native).open)(registry.native, path, file, flags, out));
    if rc != OK {
        return rc;
    }
    // The Unix VFS can reuse an fd without calling open. Check that fd here
    // before SQLite can issue its first read or initialize the pager.
    if !scope.verify((*file).handle()) {
        ((*(*file).methods).close)(file);
        (*file).methods = ptr::null();
        return CANTOPEN;
    }
    if entry == 0 {
        let original = (*file).methods;
        let mut io = *original;
        if io.version < 3 || io.shm_map.is_none() || io.shm_unmap.is_none() || io.shm_lock.is_none()
        {
            (io.close)(file);
            (*file).methods = ptr::null();
            return CANTOPEN;
        }
        io.close = close;
        io.shm_map = Some(shm_map);
        io.shm_unmap = Some(shm_unmap);
        io.shm_lock = Some(shm_lock);
        (*file).methods = Box::into_raw(Box::new(MainMethods { io, original, vfs })).cast();
    }
    OK
}

unsafe extern "C" fn close(file: *mut NativeFile) -> c_int {
    let methods = Box::from_raw((*file).methods.cast::<MainMethods>().cast_mut());
    (*file).methods = methods.original;
    ((*methods.original).close)(file)
}

unsafe extern "C" fn shm_map(
    file: *mut NativeFile,
    region: c_int,
    size: c_int,
    extend: c_int,
    out: *mut *mut c_void,
) -> c_int {
    *out = ptr::null_mut();
    let methods = &*(*file).methods.cast::<MainMethods>();
    let vfs = &methods.vfs;
    let Ok(scope) = Scope::new(vfs, 2, Some((*file).handle())) else {
        return IOERR_SHMMAP;
    };
    if (*file)
        .shm_handle()
        .is_some_and(|handle| !scope.verify(handle))
    {
        return IOERR_SHMMAP;
    }
    let rc = scope.run(|| ((*methods.original).shm_map.unwrap())(file, region, size, extend, out));
    // A process-local SHM node may already have had this region mapped. Verify
    // that native node before giving SQLite any pointer to the WAL index.
    if scope.denied.get()
        || (*file)
            .shm_handle()
            .is_some_and(|handle| !scope.verify(handle))
    {
        *out = ptr::null_mut();
        return IOERR_SHMMAP;
    }
    rc
}

unsafe extern "C" fn shm_lock(
    file: *mut NativeFile,
    offset: c_int,
    count: c_int,
    flags: c_int,
) -> c_int {
    let methods = &*(*file).methods.cast::<MainMethods>();
    // An unlock must also work after a concurrent sidecar replacement.
    if flags & 2 != 0 {
        let Ok(scope) = Scope::new(&methods.vfs, 2, Some((*file).handle())) else {
            return IOERR_SHMMAP;
        };
        if (*file)
            .shm_handle()
            .is_some_and(|handle| !scope.verify(handle))
        {
            return IOERR_SHMMAP;
        }
    }
    ((*methods.original).shm_lock.unwrap())(file, offset, count, flags)
}

unsafe extern "C" fn shm_unmap(file: *mut NativeFile, delete_flag: c_int) -> c_int {
    let methods = &*(*file).methods.cast::<MainMethods>();
    let unmap = (*methods.original).shm_unmap.unwrap();
    if delete_flag == 0 || (*file).shm_handle().is_none() {
        return unmap(file, 0);
    }
    let Ok(scope) = Scope::new(&methods.vfs, 2, Some((*file).handle())) else {
        unmap(file, 0);
        return IOERR_DELETE;
    };
    if !scope.verify((*file).shm_handle().unwrap()) {
        unmap(file, 0);
        return IOERR_DELETE;
    }
    let rc = scope.run(|| unmap(file, delete_flag));
    if scope.denied.get() {
        IOERR_DELETE
    } else {
        rc
    }
}

#[cfg(unix)]
#[path = "vfs_unix.rs"]
mod sys;
#[cfg(windows)]
#[path = "vfs_windows.rs"]
mod sys;

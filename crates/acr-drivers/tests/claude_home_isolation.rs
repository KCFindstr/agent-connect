//! Which folders an Untrusted Claude seat may start in, with a pretend home directory.

use std::fs;
use std::path::{Path, PathBuf};

use acr_drivers::claude::wire::verify_untrusted_cwd_isolated_for_home as verify;

struct Tree(PathBuf);

impl Tree {
    fn new() -> Self {
        // Build the tree where no folder above it holds a Claude configuration, except the real
        // home. The target folder is usually outside home, but a checkout may carry its own
        // `.claude`; the system temp folder is usually inside home, which the check skips.
        let real_home = acr_drivers::home::os_home_dir();
        let bases = [
            PathBuf::from(env!("CARGO_TARGET_TMPDIR")),
            std::env::temp_dir(),
        ];
        let mut roots = bases.iter().map(|base| {
            let root = fs::canonicalize(base)
                .unwrap()
                .join(format!("acr-home-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            root
        });
        let first = roots.next().unwrap();
        let root = if verify(&first, real_home.as_deref()).is_ok() {
            first
        } else {
            let _ = fs::remove_dir_all(&first);
            roots.next().unwrap()
        };
        fs::create_dir_all(root.join("home/.claude")).unwrap();
        fs::write(root.join("home/.claude/settings.json"), "{}").unwrap();
        fs::write(root.join("home/.claude.json"), "{}").unwrap();
        Self(root)
    }

    fn dir(&self, relative: &str) -> PathBuf {
        let path = self.0.join(relative);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn home(&self) -> PathBuf {
        self.0.join("home")
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(windows)]
fn link(target: &Path, at: &Path) {
    // A junction needs no privilege, unlike a symbolic link.
    let strip = |path: &Path| {
        path.to_string_lossy()
            .replace(r"\\?\", "")
            .replace('/', "\\")
    };
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J", &strip(at), &strip(target)])
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "junction");
}

#[cfg(unix)]
fn link(target: &Path, at: &Path) {
    std::os::unix::fs::symlink(target, at).unwrap();
}

/// Ancestors of the pretend home are real folders of this computer. Skip when one of them holds a
/// Claude configuration, which is refused by design.
fn surroundings_are_clean(tree: &Tree) -> bool {
    verify(&tree.dir("plain"), Some(&tree.home())).is_ok()
}

#[test]
fn home_is_skipped_and_everything_else_is_checked() {
    let tree = Tree::new();
    let home = tree.home();
    let direct = tree.dir("home/project");
    let nested = tree.dir("home/code/team/project");

    assert!(
        verify(&direct, None).is_err(),
        "an unknown home skips nothing"
    );
    assert!(
        verify(&home, Some(&home)).is_err(),
        "home itself is never a workspace"
    );

    let hostile = tree.dir("home/hostile/project");
    fs::create_dir(tree.0.join("home/hostile/.claude")).unwrap();
    assert!(
        verify(&hostile, Some(&home)).is_err(),
        "a configuration one level below home is refused"
    );
    let own = tree.dir("home/own");
    fs::write(own.join(".mcp.json"), "{}").unwrap();
    assert!(
        verify(&own, Some(&home)).is_err(),
        "the workspace's own configuration is refused"
    );
    let outside = tree.dir("outside/project");
    fs::create_dir(tree.0.join("outside/.claude")).unwrap();
    assert!(
        verify(&outside, Some(&home)).is_err(),
        "outside home every ancestor is checked"
    );

    if !surroundings_are_clean(&tree) {
        // The real home holds `.claude`: name it as home to see the rest of the walk.
        let real = acr_drivers::home::os_home_dir().expect("home");
        if verify(&tree.dir("plain"), Some(&real)).is_err() {
            // Another folder above both bases holds a configuration: nothing more to see here.
            return;
        }
        assert!(
            verify(&direct, Some(&real)).is_err(),
            "another user's home is an ordinary ancestor"
        );
        return;
    }
    assert!(verify(&direct, Some(&home)).is_ok(), "directly under home");
    assert!(verify(&nested, Some(&home)).is_ok(), "nested under home");
}

#[test]
fn links_to_home_and_into_home_do_not_hide_configuration() {
    let tree = Tree::new();
    let home = tree.home();
    tree.dir("home/hostile/project");
    fs::create_dir(tree.0.join("home/hostile/.claude")).unwrap();
    tree.dir("home/project");
    tree.dir("links");

    let alias = tree.0.join("links/alias");
    link(&home, &alias);
    assert!(
        verify(&alias, Some(&home)).is_err(),
        "a link to home is still home or a link"
    );
    assert!(
        verify(&alias.join("hostile/project"), Some(&home)).is_err(),
        "a hostile folder stays hostile through a link"
    );

    // A link from outside into a hostile folder: the given path looks clean, the real one is not.
    let hidden = tree.0.join("links/hidden");
    link(&tree.0.join("home/hostile"), &hidden);
    assert!(verify(&hidden.join("project"), Some(&home)).is_err());

    // A configuration beside the link is on the given path only, and is refused as well.
    fs::create_dir(tree.0.join("links/.claude")).unwrap();
    assert!(verify(&alias.join("project"), Some(&home)).is_err());
    fs::remove_dir(tree.0.join("links/.claude")).unwrap();

    if surroundings_are_clean(&tree) {
        assert!(
            verify(&alias.join("project"), Some(&home)).is_ok(),
            "home is recognised through a link"
        );
    }
}

#[test]
fn letter_case_of_home_does_not_matter_on_windows() {
    if !cfg!(windows) {
        return;
    }
    let tree = Tree::new();
    if !surroundings_are_clean(&tree) {
        return;
    }
    let project = tree.dir("home/project");
    let shouted = PathBuf::from(tree.home().to_string_lossy().to_uppercase());
    assert!(verify(&project, Some(&shouted)).is_ok());
}

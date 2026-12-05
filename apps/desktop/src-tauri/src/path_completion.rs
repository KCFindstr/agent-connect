use std::path::{Component, Path, PathBuf};

const MAX_PATH_BYTES: usize = 4096;
const MAX_DIRECTORY_ENTRIES: usize = 4096;
const MAX_COMPLETIONS: usize = 32;

fn plain_directory(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_dir() && !metadata.file_type().is_symlink()
}

pub(crate) fn complete(prefix: &str) -> Vec<String> {
    if prefix.len() > MAX_PATH_BYTES || prefix.chars().any(char::is_control) {
        return Vec::new();
    }
    let Some(separator) = prefix.rfind(std::path::is_separator) else {
        return Vec::new();
    };
    let (base, partial) = prefix.split_at(separator + 1);
    let directory: PathBuf = Path::new(base).components().collect();
    if !directory.is_absolute()
        || directory
            .components()
            .any(|part| part == Component::ParentDir)
    {
        return Vec::new();
    }
    let ancestors: Vec<_> = directory.ancestors().collect();
    if ancestors.into_iter().rev().any(|path| {
        std::fs::symlink_metadata(path).map_or(true, |metadata| !plain_directory(&metadata))
    }) {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    let partial = partial.to_lowercase();
    let mut results = Vec::new();
    for entry in entries.take(MAX_DIRECTORY_ENTRIES).flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.to_lowercase().starts_with(&partial)
            && base.len() + name.len() <= MAX_PATH_BYTES
            && !name.chars().any(char::is_control)
            && entry
                .file_type()
                .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())
            && std::fs::symlink_metadata(entry.path()).is_ok_and(|meta| plain_directory(&meta))
        {
            results.push(format!("{base}{name}"));
        }
    }
    results.sort_unstable();
    results.truncate(MAX_COMPLETIONS);
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn lists_only_matching_directories_and_caps_results() {
        let root =
            std::env::temp_dir().join(format!("acr-path-completion-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("repo-alpha")).unwrap();
        fs::create_dir(root.join("another-directory")).unwrap();
        fs::write(root.join("repo-file"), "").unwrap();
        let prefix = root.join("repo");
        assert_eq!(
            complete(prefix.to_str().unwrap()),
            vec![root.join("repo-alpha").to_string_lossy().into_owned()]
        );
        for i in 0..40 {
            fs::create_dir(root.join(format!("repo-{i:02}"))).unwrap();
        }
        assert_eq!(complete(prefix.to_str().unwrap()).len(), MAX_COMPLETIONS);
        assert!(complete("relative/prefix").is_empty());
        assert!(complete(&format!("{}/../", root.display())).is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn skips_directory_links_and_does_not_descend_through_them() {
        let root = std::env::temp_dir().join(format!("acr-path-link-{}", uuid::Uuid::new_v4()));
        let outside = root.join("outside");
        let listing = root.join("listed");
        fs::create_dir_all(outside.join("private-directory")).unwrap();
        fs::create_dir(&listing).unwrap();
        let link = listing.join("linked");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_dir(&outside, &link).or_else(|_| {
            let status = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .output()?;
            if status.status.success() {
                Ok(())
            } else {
                Err(std::io::Error::other("could not create test junction"))
            }
        });
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&outside, &link);
        created.unwrap();
        assert!(complete(listing.join("link").to_str().unwrap()).is_empty());
        assert!(complete(&format!("{}/", link.display())).is_empty());
        #[cfg(windows)]
        fs::remove_dir(&link).unwrap();
        #[cfg(unix)]
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}

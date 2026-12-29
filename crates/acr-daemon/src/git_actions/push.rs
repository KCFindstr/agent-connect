use super::*;
use sha2::{Digest, Sha256};

async fn query(root: &Path, args: &[&str]) -> CoreResult<String> {
    let (code, stdout, _) = exec_git_with_code(root, args, git_timeout()).await?;
    if code != Some(0) {
        return Err(conflict(
            "Could not find the current branch or its push destination.",
        ));
    }
    Ok(stdout.trim_end_matches(['\r', '\n']).to_owned())
}

// Never send URL credentials, query tokens or the raw Git error stream to the webview.
fn repository_label(url: &str) -> String {
    if let Some((scheme, rest)) = url.split_once("://") {
        let rest = rest.split(['?', '#']).next().unwrap_or_default();
        if scheme.eq_ignore_ascii_case("file") {
            return rest.to_owned();
        }
        let (authority, path) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        return format!("{host}{path}");
    }
    if let Some((before_colon, after_colon)) = url.split_once(':') {
        let is_windows_drive =
            before_colon.len() == 1 && before_colon.as_bytes()[0].is_ascii_alphabetic();
        if !is_windows_drive && !before_colon.contains(['/', '\\']) {
            let host = before_colon
                .rsplit_once('@')
                .map_or(before_colon, |(_, host)| host);
            return format!("{host}:{after_colon}");
        }
    }
    url.to_owned()
}

async fn preview(root: &Path) -> CoreResult<GitPushTarget> {
    let head = query(root, &["symbolic-ref", "--quiet", "HEAD"])
        .await
        .map_err(|_| conflict("Check out a branch before pushing."))?;
    let branch = head
        .strip_prefix("refs/heads/")
        .ok_or_else(|| conflict("Check out a branch before pushing."))?;
    let metadata = query(root, &["for-each-ref", "--format=%(objectname)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(push:remotename)", &head]).await?;
    let mut fields = metadata.split('\t');
    let commit = fields.next().unwrap_or_default();
    if commit.is_empty() {
        return Err(conflict("Commit changes before pushing."));
    }
    let upstream = fields.next().unwrap_or_default();
    let merge = fields.next().unwrap_or_default();
    let push_remote = fields.next().unwrap_or_default();
    let remotes = query(root, &["remote"]).await?;
    let names: Vec<_> = remotes.lines().collect();
    let remote = if !push_remote.is_empty() {
        push_remote
    } else if !upstream.is_empty() {
        upstream
    } else if let [only] = names.as_slice() {
        *only
    } else if names.contains(&"origin") {
        "origin"
    } else {
        return Err(conflict(
            "Configure a Git push remote for this branch first.",
        ));
    };
    if !names.contains(&remote) || remote.starts_with('-') || remote == "." {
        return Err(conflict("Set a valid remote before pushing."));
    }
    let publish = upstream.is_empty();
    let destination = if !publish && remote == upstream {
        merge
            .strip_prefix("refs/heads/")
            .ok_or_else(|| conflict("The upstream is not a branch."))?
    } else {
        branch
    };
    let urls = query(root, &["remote", "get-url", "--push", "--all", remote]).await?;
    if urls.lines().count() != 1 || urls.starts_with('-') {
        return Err(conflict("Push requires one destination URL."));
    }
    let (_, mirror, _) = exec_git_with_code(
        root,
        &[
            "config",
            "--bool",
            "--get",
            &format!("remote.{remote}.mirror"),
        ],
        git_timeout(),
    )
    .await?;
    if mirror.trim() == "true" {
        return Err(conflict("Mirror remotes cannot be pushed here."));
    }
    Ok(GitPushTarget {
        branch: branch.into(),
        remote: remote.into(),
        destination: destination.into(),
        commit: commit.into(),
        repository: repository_label(&urls),
        fingerprint: format!("{:x}", Sha256::digest(urls.as_bytes())),
        publish,
    })
}

pub(super) async fn run(
    root: &Path,
    confirmed: Option<GitPushTarget>,
    trusted: bool,
) -> CoreResult<GitActionResult> {
    let target = preview(root).await?;
    let Some(expected) = confirmed else {
        return Ok(GitActionResult {
            ok: true,
            branch: Some(target.branch.clone()),
            commit_sha: Some(target.commit.clone()),
            message: String::new(),
            push: Some(target),
        });
    };
    if target != expected {
        return Err(conflict(
            "Branch, commit or destination changed. Review Push again.",
        ));
    }
    // Pin the source to the exact reviewed commit, even if an agent commits during the push.
    let spec = format!("{}:refs/heads/{}", target.commit, target.destination);
    let tags_flag = if git_push_tags() {
        "--follow-tags"
    } else {
        "--no-follow-tags"
    };
    let push_args = [
        "push",
        "--porcelain",
        tags_flag,
        "--recurse-submodules=no",
        "--",
        &target.remote,
        &spec,
    ];
    let (code, stdout, stderr) =
        exec_git_for_trust(root, &push_args, git_long_timeout(), trusted).await?;
    if code != Some(0) {
        return Err(conflict(
            if stdout.contains("[rejected]") || stderr.contains("non-fast-forward") {
                "Push rejected. Fetch and reconcile remote changes first."
            } else {
                "Push failed. Check the remote, Git credentials and branch permissions."
            },
        ));
    }
    if target.publish {
        // A raw commit refspec cannot use push -u. Only set tracking after Git accepted it.
        let upstream = format!(
            "--set-upstream-to=refs/remotes/{}/{}",
            target.remote, target.destination
        );
        let _ = exec_git_for_trust(
            root,
            &["branch", &upstream, "--", &target.branch],
            git_timeout(),
            trusted,
        )
        .await;
    }
    Ok(GitActionResult {
        ok: true,
        message: "Pushed".into(),
        branch: Some(target.branch),
        commit_sha: Some(target.commit),
        push: None,
    })
}

#[cfg(test)]
mod tests {
    use super::repository_label;

    #[test]
    fn repository_label_strips_only_userinfo_before_host() {
        assert_eq!(
            repository_label("git@github.com:org/repo@v2.git"),
            "github.com:org/repo@v2.git"
        );
        assert_eq!(
            repository_label("https://user@github.com/org/repo@v2.git"),
            "github.com/org/repo@v2.git"
        );
        assert_eq!(
            repository_label("https://user:secret@github.com/org/repo@v2.git?token=1#frag"),
            "github.com/org/repo@v2.git"
        );
        assert_eq!(
            repository_label(r"C:\Users\me@corp\repo.git"),
            r"C:\Users\me@corp\repo.git"
        );
        assert_eq!(
            repository_label("/home/me@corp/repo@v2.git"),
            "/home/me@corp/repo@v2.git"
        );
        assert_eq!(
            repository_label("file:///C:/Users/me@corp/repo.git"),
            "/C:/Users/me@corp/repo.git"
        );
    }
}

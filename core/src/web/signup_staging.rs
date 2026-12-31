//! Local disposable server; the production entry point never calls this module.

use super::{Site, accounts, router_with_accounts};
use std::{
    fs::{DirBuilder, File, OpenOptions},
    io::{self, Read},
    net::SocketAddr,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::Arc,
};

const MAX_CA_BYTES: u64 = 64 * 1024;
const MAX_RELAY_ACCOUNT_BYTES: u64 = 8 * 1024;

/// Runs the apex signup router on loopback using a fresh account store.
/// An external relay requires an explicit private account file.
pub async fn serve(
    root: &Path,
    data: &Path,
    http_listen: SocketAddr,
    smtp_relay: SocketAddr,
    ca_path: &Path,
    relay_account_path: Option<&Path>,
) -> io::Result<()> {
    if !http_listen.ip().is_loopback()
        || smtp_relay.port() == 0
        || (relay_account_path.is_none() && !smtp_relay.ip().is_loopback())
    {
        return Err(io::Error::other(
            "Signup staging requires loopback HTTP and a relay account file for external SMTP",
        ));
    }
    let metadata = ca_path.symlink_metadata()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CA_BYTES {
        return Err(io::Error::other("Invalid staging CA certificate"));
    }
    let mut ca_pem = Vec::new();
    File::open(ca_path)?
        .take(MAX_CA_BYTES + 1)
        .read_to_end(&mut ca_pem)?;
    if ca_pem.is_empty() || ca_pem.len() as u64 > MAX_CA_BYTES {
        return Err(io::Error::other("Invalid staging CA certificate"));
    }

    let root = root.canonicalize()?;
    let relay_account = relay_account_path
        .map(|path| read_relay_account(path, &root))
        .transpose()?;
    let parent = data
        .parent()
        .filter(|parent| parent.is_absolute())
        .ok_or_else(|| io::Error::other("An absolute, unused staging data path is required"))?
        .canonicalize()?;
    let name = data
        .file_name()
        .ok_or_else(|| io::Error::other("An unused staging data path is required"))?;
    let data = parent.join(name);
    if data.starts_with(&root) || root.starts_with(&data) {
        return Err(io::Error::other(
            "Signup staging data and web root must be separate",
        ));
    }
    // Deliberately create without recursive/exist-ok semantics. Never reuse
    // an existing account database or consult production configuration.
    DirBuilder::new().mode(0o700).create(&data)?;
    let mut site = Site::open(&root, &data)?;
    site.accounts = Some(accounts::Accounts::open(&data)?);
    let site = Arc::new(site);
    let accounts = accounts::staging_routes(Arc::clone(&site), smtp_relay, &ca_pem, relay_account)?;
    let listener = tokio::net::TcpListener::bind(http_listen).await?;
    eprintln!(
        "isolated signup staging listening on {}",
        listener.local_addr()?
    );
    axum::serve(listener, router_with_accounts(site, accounts)).await
}

fn read_relay_account(path: &Path, web_root: &Path) -> io::Result<accounts::RelayAccount> {
    let invalid = || {
        io::Error::other(
            "SMTP relay account must be a private file outside source checkouts and the web root",
        )
    };
    let directory = path
        .parent()
        .filter(|parent| parent.is_absolute())
        .ok_or_else(invalid)?
        .canonicalize()?;
    if directory.starts_with(web_root) {
        return Err(invalid());
    }
    // Linked worktrees use a .git file and ordinary checkouts a directory.
    for parent in directory.ancestors() {
        if parent.join(".git").try_exists()? {
            return Err(invalid());
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join(path.file_name().ok_or_else(invalid)?))?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.permissions().mode() & 0o077 != 0
        || metadata.len() > MAX_RELAY_ACCOUNT_BYTES
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(MAX_RELAY_ACCOUNT_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_RELAY_ACCOUNT_BYTES {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes).map_err(|_| io::Error::other("Invalid SMTP relay account"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn relay_file_must_be_outside_a_linked_or_ordinary_checkout() {
        let private = std::env::temp_dir().join(format!(
            "bapx-relay-path-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        DirBuilder::new().mode(0o700).create(&private).unwrap();
        let directory = private.join("subdirectory");
        fs::create_dir(&directory).unwrap();
        let path = directory.join("relay.json");
        {
            use std::io::Write;
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .unwrap();
            file.write_all(
                br#"{"recipient":"fixture@example.test","username":"test","password":"test"}"#,
            )
            .unwrap();
        }
        let web = private.join("web");
        assert!(read_relay_account(&path, &web).is_ok());
        let marker = private.join(".git");
        fs::write(&marker, "gitdir: unused").unwrap();
        assert!(read_relay_account(&path, &web).is_err());
        fs::remove_file(&marker).unwrap();
        fs::create_dir(marker).unwrap();
        assert!(read_relay_account(&path, &web).is_err());
        fs::remove_dir_all(private).unwrap();
    }
}

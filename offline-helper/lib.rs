use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");
const APP_COMPATIBILITY_EPOCH: u32 = 1;
const PRODUCTION_APP_INFO_PATH: &str = "/production-app-info";
const API_ADDRESS: &str = "127.0.0.1:43128";
const WORKSPACE_PATH: &str = r"C:\TSE\NAIADD";

const PRODUCTION_APP_BASE_URL: &str = "https://naiadd.vercel.app";
const REMOTE_APP_MANIFEST_URL: &str =
    "https://naiadd.vercel.app/offline-app-manifest.json";
const APP_MANIFEST_FILENAME: &str = "offline-app-manifest.json";
const PRODUCTION_LAUNCH_URL: &str = "https://naiadd.vercel.app/";
const LOCAL_LAUNCH_URL: &str = "http://127.0.0.1:43128/?session=offline";
const SESSION_CHOOSER_URL: &str = "http://127.0.0.1:43128/session";

const SNAPSHOT_FILENAME: &str = "NAIADD_Offline_Snapshot.naiadd";
const SNAPSHOT_META_FILENAME: &str = "NAIADD_Offline_SnapshotMeta.json";
const SNAPSHOT_INDEX_FILENAME: &str = "NAIADD_Offline_SnapshotIndex.naiadd";
// A single encrypted-component bundle is the authoritative cross-origin copy.
// Legacy snapshot files remain available for external tools.
const PRODUCTION_BUNDLE_FILENAME: &str = "NAIADD_Offline_Production.naiadd";
const PRODUCTION_BUNDLE_PATH: &str = "/production-bundle";
const PRODUCTION_META_PATH: &str = "/production-bundle-meta";
const PRODUCTION_KEY_PATH: &str = "/production-bundle-key";
const SNAPSHOT_KEY_PATH: &str = "/snapshot-key";
const WINDOWS_SNAPSHOT_KEY_SERVICE: &str = "NAIADD Offline Snapshot";
const WINDOWS_SNAPSHOT_KEY_ACCOUNT: &str = "production-snapshot";
const USER_PROFILE_FILENAME: &str = "NAIADD_Offline_User.json";
const SURVEY_STATE_FILENAME: &str = "NAIADD_Offline_SurveyState.json";
const SAVED_QUERIES_FILENAME: &str = "NAIADD_Offline_SavedQueries.json";
const THEME_STATE_FILENAME: &str = "NAIADD_Offline_Theme.json";
const APP_FOLDER: &str = "app";
const MAX_REQUEST_BYTES: usize = 256 * 1024 * 1024;
const WINDOWS_CREDENTIAL_SERVICE: &str = "NAIADD Offline Workstation";
const WORKSTATION_CREDENTIAL_PATH: &str = "/workstation-credential";
const APP_UPDATE_PATH: &str = "/update-app";
const HELPER_SHUTDOWN_PATH: &str = "/shutdown";
const HELPER_IDLE_TIMEOUT: Duration = Duration::from_secs(90 * 60);
const HELPER_IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(30);

static APP_UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static LAST_HELPER_ACTIVITY_MS: OnceLock<std::sync::atomic::AtomicU64> = OnceLock::new();
static LAST_APP_UPDATE_RESULT: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LAST_APP_UPDATE_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static LAST_APP_UPDATE_AT: OnceLock<Mutex<Option<String>>> = OnceLock::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HelperStatus {
    ok: bool,
    helper: &'static str,
    version: &'static str,
    workspace_path: String,
    workspace_exists: bool,
    workspace_writable: bool,
    snapshot_exists: bool,
    production_bundle_version: u8,
    survey_archive_version: u8,
    submission_delivery_version: u8,
    offline_app_compatibility_epoch: Option<u32>,
    offline_app_exists: bool,
    offline_app_url: String,
    offline_app_version: Option<String>,
    app_update_in_progress: bool,
    last_app_update_result: Option<String>,
    last_app_update_error: Option<String>,
    last_app_update_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfflineAppManifest {
    format: String,
    version: String,
    built_at: String,
    #[serde(default)]
    compatibility_epoch: u32,
    #[serde(default)]
    minimum_helper_version: String,
    files: Vec<OfflineAppFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OfflineAppFile {
    path: String,
    size: u64,
    sha256: String,
}

#[derive(Debug, Deserialize)]
struct WorkstationCredentialRequest {
    email: String,
    password: String,
}


#[derive(Debug, Deserialize)]
struct SnapshotKeyRequest {
    snapshot_key: String,
}

#[derive(Debug, Deserialize)]
struct HelperProbeStatus {
    ok: bool,
    version: String,
}

fn current_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn helper_activity_slot() -> &'static std::sync::atomic::AtomicU64 {
    LAST_HELPER_ACTIVITY_MS.get_or_init(|| {
        std::sync::atomic::AtomicU64::new(current_unix_millis())
    })
}

fn mark_helper_activity() {
    helper_activity_slot().store(current_unix_millis(), Ordering::SeqCst);
}

fn helper_idle_for() -> Duration {
    let now = current_unix_millis();
    let last = helper_activity_slot().load(Ordering::SeqCst);
    Duration::from_millis(now.saturating_sub(last))
}

fn update_status_slot(
    slot: &'static OnceLock<Mutex<Option<String>>>,
    value: Option<String>,
) {
    let mutex = slot.get_or_init(|| Mutex::new(None));

    if let Ok(mut guard) = mutex.lock() {
        *guard = value;
    }
}

fn read_status_slot(
    slot: &'static OnceLock<Mutex<Option<String>>>,
) -> Option<String> {
    slot.get()
        .and_then(|mutex| mutex.lock().ok())
        .and_then(|guard| guard.clone())
}

fn current_update_timestamp() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

fn mark_app_update_started() {
    update_status_slot(
        &LAST_APP_UPDATE_RESULT,
        Some("checking".to_string()),
    );
    update_status_slot(&LAST_APP_UPDATE_ERROR, None);
    update_status_slot(
        &LAST_APP_UPDATE_AT,
        Some(current_update_timestamp()),
    );
}

fn mark_app_update_finished(result: &str, error: Option<String>) {
    update_status_slot(
        &LAST_APP_UPDATE_RESULT,
        Some(result.to_string()),
    );
    update_status_slot(&LAST_APP_UPDATE_ERROR, error);
    update_status_slot(
        &LAST_APP_UPDATE_AT,
        Some(current_update_timestamp()),
    );
}


fn probe_running_helper() -> Option<HelperProbeStatus> {
    Client::builder()
        .connect_timeout(Duration::from_millis(500))
        .timeout(Duration::from_millis(900))
        .build()
        .ok()
        .and_then(|client| {
            client
                .get(format!("http://{API_ADDRESS}/status"))
                .send()
                .ok()
        })
        .and_then(|response| {
            if response.status().is_success() {
                response.json::<HelperProbeStatus>().ok()
            } else {
                None
            }
        })
        .filter(|status| status.ok)
}

fn helper_is_running() -> bool {
    probe_running_helper().is_some()
}

fn request_running_helper_shutdown() -> bool {
    Client::builder()
        .connect_timeout(Duration::from_millis(500))
        .timeout(Duration::from_millis(1200))
        .build()
        .ok()
        .and_then(|client| {
            client
                .post(format!("http://{API_ADDRESS}{HELPER_SHUTDOWN_PATH}"))
                .send()
                .ok()
        })
        .map(|response| response.status().is_success())
        .unwrap_or(false)
}

fn ensure_background_helper_running() {
    if let Some(status) = probe_running_helper() {
        if status.version == HELPER_VERSION {
            return;
        }

        eprintln!(
            "A different NAIADD Offline Helper version is running ({}). Requesting shutdown before launching version {}.",
            status.version,
            HELPER_VERSION
        );

        if request_running_helper_shutdown() {
            for _ in 0..30 {
                if !helper_is_running() {
                    break;
                }

                thread::sleep(Duration::from_millis(100));
            }
        }

        if helper_is_running() {
            eprintln!(
                "The older NAIADD Offline Helper is still running and must be closed before the new helper can start."
            );
            return;
        }
    }

    let executable = match std::env::current_exe() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("Unable to locate NAIADD Offline Helper executable: {error}");
            return;
        }
    };

    if let Err(error) = Command::new(executable).spawn() {
        eprintln!("Unable to start NAIADD Offline Helper background service: {error}");
        return;
    }

    // First launch verifies and stages the full offline geography/distribution bundle.
    for _ in 0..600 {
        if let Some(status) = probe_running_helper() {
            if status.version == HELPER_VERSION {
                return;
            }
        }

        thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(target_os = "windows")]
fn open_default_browser(url: &str) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "windows"))]
fn open_default_browser(_url: &str) -> Result<(), String> {
    Err("NAIADD workstation launching is only supported on Windows.".to_string())
}

pub fn launch_naiadd() {
    ensure_background_helper_running();

    if let Err(error) = open_default_browser(SESSION_CHOOSER_URL) {
        eprintln!(
            "Unable to open the NAIADD session chooser at {SESSION_CHOOSER_URL}: {error}"
        );
    }
}


fn request_header_value(headers: &str, requested_name: &str) -> Option<String> {
    headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;

        if name.trim().eq_ignore_ascii_case(requested_name) {
            Some(value.trim().to_string())
        } else {
            None
        }
    })
}


fn navigator_origin_allowed_for_app_update(headers: &str) -> bool {
    let origin = request_header_value(headers, "origin");
    let host = request_header_value(headers, "host")
        .unwrap_or_default()
        .to_ascii_lowercase();

    match origin.as_deref() {
        Some("https://naiadd.vercel.app") => true,
        Some("http://127.0.0.1:43128") => true,
        Some("http://localhost:43128") => true,
        Some("http://localhost:5173") => true,
        Some("http://127.0.0.1:5173") => true,
        Some("http://localhost:1421") => true,
        Some(_) => false,
        None => {
            host == "127.0.0.1:43128"
                || host == "localhost:43128"
        }
    }
}

fn credential_request_allowed(headers: &str) -> bool {
    let origin = request_header_value(headers, "origin");
    let host = request_header_value(headers, "host")
        .unwrap_or_default()
        .to_ascii_lowercase();

    match origin.as_deref() {
        Some("https://naiadd.vercel.app") => true,
        Some("http://127.0.0.1:43128") => true,
        Some("http://localhost:43128") => true,
        Some("http://localhost:5173") => true,
        Some("http://127.0.0.1:5173") => true,
        Some("http://localhost:1421") => true,
        Some(_) => false,
        None => {
            host == "127.0.0.1:43128"
                || host == "localhost:43128"
        }
    }
}

fn read_offline_profile_email() -> Option<String> {
    let bytes = fs::read(user_profile_path()).ok()?;
    let value = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;

    /*
     * NAIADD stores the durable workstation user as:
     *
     * {
     *   "format": "NAIADD_OFFLINE_USER_PROFILE_V1",
     *   "uid": "...",
     *   "updatedAt": "...",
     *   "profile": {
     *     "email": "user@example.com",
     *     ...
     *   }
     * }
     *
     * The original helper looked only for a top-level "email", which meant it
     * could SAVE a Windows credential after login but could never determine
     * which Credential Manager entry to READ on the next launch.
     *
     * Support the current nested NAIADD format and retain the top-level lookup
     * as a compatibility fallback for any older workstation profile files.
     */
    let email = value
        .get("profile")
        .and_then(|profile| profile.get("email"))
        .and_then(|email| email.as_str())
        .or_else(|| value.get("email").and_then(|email| email.as_str()))?;

    let email = email.trim();

    if email.is_empty() {
        None
    } else {
        Some(email.to_owned())
    }
}

fn credential_entry(email: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(WINDOWS_CREDENTIAL_SERVICE, email)
        .map_err(|error| error.to_string())
}

fn save_windows_workstation_credential(
    email: &str,
    password: &str,
) -> Result<(), String> {
    if email.trim().is_empty() || password.is_empty() {
        return Err("Email and password are required.".to_string());
    }

    credential_entry(email.trim())?
        .set_password(password)
        .map_err(|error| error.to_string())
}

fn read_windows_workstation_credential() -> Result<Option<(String, String)>, String> {
    let email = match read_offline_profile_email() {
        Some(email) => email,
        None => return Ok(None),
    };

    let entry = credential_entry(&email)?;

    match entry.get_password() {
        Ok(password) => Ok(Some((email, password))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn delete_windows_workstation_credential() -> Result<(), String> {
    let email = match read_offline_profile_email() {
        Some(email) => email,
        None => return Ok(()),
    };

    let entry = credential_entry(&email)?;

    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}


fn snapshot_key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(
        WINDOWS_SNAPSHOT_KEY_SERVICE,
        WINDOWS_SNAPSHOT_KEY_ACCOUNT,
    )
    .map_err(|error| error.to_string())
}

fn save_windows_snapshot_key(snapshot_key: &str) -> Result<(), String> {
    let key = snapshot_key.trim();

    if key.len() != 128 || !key.chars().all(|character| character.is_ascii_hexdigit()) {
        return Err("Snapshot key must be a 128-character hexadecimal key.".to_string());
    }

    snapshot_key_entry()?
        .set_password(key)
        .map_err(|error| error.to_string())
}

fn read_windows_snapshot_key() -> Result<Option<String>, String> {
    let entry = snapshot_key_entry()?;

    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn workspace_path() -> PathBuf {
    PathBuf::from(WORKSPACE_PATH)
}

fn snapshot_path() -> PathBuf {
    workspace_path().join(SNAPSHOT_FILENAME)
}

fn snapshot_meta_path() -> PathBuf {
    workspace_path().join(SNAPSHOT_META_FILENAME)
}

fn snapshot_index_path() -> PathBuf {
    workspace_path().join(SNAPSHOT_INDEX_FILENAME)
}

fn app_path() -> PathBuf {
    workspace_path().join(APP_FOLDER)
}

fn app_manifest_path() -> PathBuf {
    app_path().join(APP_MANIFEST_FILENAME)
}

fn user_profile_path() -> PathBuf {
    workspace_path().join(USER_PROFILE_FILENAME)
}

fn survey_state_path() -> PathBuf {
    workspace_path().join(SURVEY_STATE_FILENAME)
}

fn saved_queries_path() -> PathBuf {
    workspace_path().join(SAVED_QUERIES_FILENAME)
}

fn theme_state_path() -> PathBuf {
    workspace_path().join(THEME_STATE_FILENAME)
}

fn ensure_workspace() -> (bool, bool) {
    let path = workspace_path();

    if fs::create_dir_all(&path).is_err() {
        return (path.exists(), false);
    }

    let probe = path.join(".naiadd_write_test");

    let writable = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe)
        .and_then(|mut file| file.write_all(b"NAIADD"))
        .is_ok();

    let _ = fs::remove_file(probe);

    (path.exists(), writable)
}

fn recover_interrupted_app_swap() -> std::io::Result<()> {
    let destination = app_path();
    if !destination.exists() {
        for name in ["app.previous", "app.old"] {
            let previous = workspace_path().join(name);
            if previous.join("index.html").is_file() {
                fs::rename(previous, &destination)?;
                break;
            }
        }
    }
    Ok(())
}

// Never replace a working installed app during the build, or downgrade a
// newer remote-installed app on ordinary helper restart.
fn install_bundled_offline_app(resource_dir: &Path) -> std::io::Result<()> {
    recover_interrupted_app_swap()?;
    let bundled = resource_dir.join("naiadd-app");
    let bundled_manifest: OfflineAppManifest = serde_json::from_slice(&fs::read(bundled.join(APP_MANIFEST_FILENAME))?)
        .map_err(|error| invalid_archive(&format!("Bundled app manifest invalid: {error}")))?;
    validate_release_manifest(&bundled_manifest).map_err(|e| invalid_archive(&e))?;
    if let Some(local) = read_local_app_manifest() {
        if local_app_matches_manifest(&local).unwrap_or(false) &&
           (local.version == bundled_manifest.version || manifest_is_older(&bundled_manifest, &local)) {
            return Ok(());
        }
    }
    if !app_matches_manifest(&bundled, &bundled_manifest).map_err(|e| invalid_archive(&e))? {
        return Err(invalid_archive("Bundled offline application failed checksum verification."));
    }
    let staging=workspace_path().join("app.new");
    let _=fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    for entry in &bundled_manifest.files {
        let relative=safe_manifest_relative_path(&entry.path).ok_or_else(||invalid_archive("Invalid bundled app path"))?;
        let dest=staging.join(&relative);
        if let Some(parent)=dest.parent(){fs::create_dir_all(parent)?;}
        fs::copy(bundled.join(relative),dest)?;
    }
    fs::copy(bundled.join(APP_MANIFEST_FILENAME),staging.join(APP_MANIFEST_FILENAME))?;
    if !app_matches_manifest(&staging,&bundled_manifest).map_err(|e|invalid_archive(&e))? {
        return Err(invalid_archive("Staged bundled application failed checksum verification."));
    }
    swap_verified_application(&staging, &bundled_manifest).map_err(|e| invalid_archive(&e))
}

fn read_local_app_manifest() -> Option<OfflineAppManifest> {
    let bytes = fs::read(app_manifest_path()).ok()?;
    serde_json::from_slice::<OfflineAppManifest>(&bytes).ok()
}

fn safe_manifest_relative_path(value: &str) -> Option<PathBuf> {
    if value.is_empty() || value.chars().any(|c| c.is_control() || matches!(c, '\\' | ':' | '%' | '?' | '#' | '*' | '<' | '>' | '|' | '"')) ||
        value.split('/').any(|part| {
            let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            part.is_empty() || part == "." || part == ".." || part.ends_with('.') || part.ends_with(' ') ||
            matches!(stem.as_str(),"CON"|"PRN"|"AUX"|"NUL"|"COM1"|"COM2"|"COM3"|"COM4"|"COM5"|"COM6"|"COM7"|"COM8"|"COM9"|"LPT1"|"LPT2"|"LPT3"|"LPT4"|"LPT5"|"LPT6"|"LPT7"|"LPT8"|"LPT9")
        }) {
        return None;
    }
    let path=Path::new(value);
    if path.components().any(|component| !matches!(component,Component::Normal(_))) {
        return None;
    }
    Some(path.to_path_buf())
}

fn version_parts(value: &str) -> Option<[u32;3]> {
    let parts: Vec<u32> = value.split('.').map(str::parse::<u32>).collect::<Result<_,_>>().ok()?;
    parts.try_into().ok()
}

fn manifest_is_older(incoming: &OfflineAppManifest, installed: &OfflineAppManifest) -> bool {
    incoming.compatibility_epoch < installed.compatibility_epoch ||
       (incoming.compatibility_epoch == installed.compatibility_epoch && incoming.built_at < installed.built_at)
}

fn validate_release_manifest(manifest: &OfflineAppManifest) -> Result<(), String> {
    if manifest.format != "NAIADD_OFFLINE_APP_MANIFEST_V1" || manifest.version.is_empty() ||
       manifest.compatibility_epoch < APP_COMPATIBILITY_EPOCH || manifest.files.is_empty() {
        return Err("Production app predates this modernization or has an invalid manifest; the working app was retained.".into());
    }
    let required=version_parts(&manifest.minimum_helper_version).ok_or("Invalid minimum helper version.")?;
    if required>version_parts(HELPER_VERSION).ok_or("Invalid installed helper version.")? {
        return Err("This production application requires a newer Offline Helper.".into());
    }
    let mut names=std::collections::HashSet::new();
    for file in &manifest.files {
        if safe_manifest_relative_path(&file.path).is_none() || file.path.to_ascii_lowercase().starts_with("downloads/") ||
           file.path.eq_ignore_ascii_case(APP_MANIFEST_FILENAME) || !names.insert(file.path.to_ascii_lowercase()) ||
           file.sha256.len()!=64 || !file.sha256.bytes().all(|c|c.is_ascii_hexdigit()) {
            return Err(format!("Invalid or duplicate offline application path: {}",file.path));
        }
    }
    for path in ["index.html","data/data_entry_lists.json","data/species_list.json",
        "data/distributions/observations/manifest.json","data/distributions/lookups/species-reference.json",
        "spatial/counties.geojson","spatial/states.geojson","spatial/huc06.geojson","spatial/huc08.geojson",
        "spatial/physiographic_provinces.geojson","spatial/distributions/huc10.geojson","spatial/distributions/huc12.geojson",
        "spatial/distributions/te-waters.geojson"] {
        if !names.contains(path) {return Err(format!("Required offline resource missing: {path}"));}
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn production_file_url(relative_path: &str) -> Result<reqwest::Url, String> {
    let base = reqwest::Url::parse(&format!("{PRODUCTION_APP_BASE_URL}/"))
        .map_err(|error| error.to_string())?;

    base.join(relative_path)
        .map_err(|error| error.to_string())
}


fn app_file_matches(root: &Path,file: &OfflineAppFile) -> bool {
    let Some(relative)=safe_manifest_relative_path(&file.path) else {return false;};
    let path=root.join(relative);
    let Ok(metadata)=fs::symlink_metadata(&path) else {return false;};
    if !metadata.is_file() || metadata.len()!=file.size || metadata.file_type().is_symlink(){return false;}
    fs::read(path).map(|bytes|sha256_hex(&bytes)==file.sha256.to_lowercase()).unwrap_or(false)
}
fn app_matches_manifest(root: &Path,manifest: &OfflineAppManifest) -> Result<bool,String> {
    if manifest.format!="NAIADD_OFFLINE_APP_MANIFEST_V1" || manifest.files.is_empty() || !root.join("index.html").is_file(){return Ok(false);}
    Ok(manifest.files.iter().all(|file|app_file_matches(root,file)))
}
fn local_app_matches_manifest(manifest: &OfflineAppManifest) -> Result<bool,String> {
    app_matches_manifest(&app_path(),manifest)
}

fn swap_verified_application(staging: &Path,manifest: &OfflineAppManifest) -> Result<(),String> {
    let destination=app_path();
    let previous=workspace_path().join("app.previous");
    recover_interrupted_app_swap().map_err(|e|e.to_string())?;
    if previous.exists(){fs::remove_dir_all(&previous).map_err(|e|e.to_string())?;}
    if destination.exists(){fs::rename(&destination,&previous).map_err(|e|e.to_string())?;}
    if let Err(error)=fs::rename(staging,&destination){
        if previous.exists()&&!destination.exists(){let _=fs::rename(&previous,&destination);}
        return Err(error.to_string());
    }
    if !local_app_matches_manifest(manifest).unwrap_or(false) {
        let _=fs::remove_dir_all(&destination);
        if previous.exists(){fs::rename(&previous,&destination).map_err(|e|format!("Final validation failed and restoration requires attention: {e}"))?;}
        return Err("Offline application failed final validation; previous working copy retained.".into());
    }
    let _=fs::remove_dir_all(previous);
    Ok(())
}

fn fetch_remote_app_manifest(client: &Client) -> Result<OfflineAppManifest,String> {
    let url=format!("{}?naiadd_helper_version={}&ts={}",REMOTE_APP_MANIFEST_URL,HELPER_VERSION,current_unix_millis());
    client.get(url).header("Cache-Control","no-cache, no-store, max-age=0")
        .header("Pragma","no-cache").send().and_then(|r|r.error_for_status())
        .map_err(|e|e.to_string())?.json::<OfflineAppManifest>().map_err(|e|e.to_string())
}

fn update_offline_app_from_production() -> Result<bool, String> {
    let client = Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(30))
        .user_agent(format!("NAIADD-Offline-Helper/{HELPER_VERSION}"))
        .build()
        .map_err(|error| error.to_string())?;

    let remote_manifest=fetch_remote_app_manifest(&client)?;
    validate_release_manifest(&remote_manifest)?;
    if let Some(local_manifest)=read_local_app_manifest(){
        if manifest_is_older(&remote_manifest,&local_manifest) {
            return Err("Production manifest is older than the installed candidate; the working offline app was retained.".into());
        }
        if local_manifest.version==remote_manifest.version && local_app_matches_manifest(&remote_manifest)? {
            return Ok(false);
        }
    }
    let staging = workspace_path().join("app.update");
    let destination = app_path();
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|error| error.to_string())?;

    for file in &remote_manifest.files {
        let relative_path = safe_manifest_relative_path(&file.path)
            .ok_or_else(|| format!("Unsafe application path: {}", file.path))?;

        let output_path=staging.join(&relative_path);
        if let Some(parent)=output_path.parent(){fs::create_dir_all(parent).map_err(|e|e.to_string())?;}
        // Static distribution and geography files are large; reuse verified
        // unchanged files rather than downloading them on every frontend update.
        if app_file_matches(&destination,file) {
            fs::copy(destination.join(&relative_path),&output_path).map_err(|e|e.to_string())?;
            continue;
        }

        let url = production_file_url(&file.path)?;

        let bytes = client
            .get(url)
            .header("Cache-Control", "no-cache")
            .send()
            .and_then(|response| response.error_for_status())
            .map_err(|error| {
                format!("Unable to download {}: {error}", file.path)
            })?
            .bytes()
            .map_err(|error| error.to_string())?;

        if bytes.len() as u64 != file.size {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!(
                "Downloaded file size did not match for {}.",
                file.path
            ));
        }

        if sha256_hex(&bytes) != file.sha256.to_lowercase() {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!(
                "Downloaded file checksum did not match for {}.",
                file.path
            ));
        }

        fs::write(output_path, &bytes).map_err(|error| error.to_string())?;
    }

    if !staging.join("index.html").is_file() {
        let _ = fs::remove_dir_all(&staging);
        return Err("Downloaded NAIADD application is missing index.html.".to_string());
    }

    /*
     * Verify the complete staged application before touching the working copy.
     * The manifest is intentionally written LAST, after every production file
     * has been downloaded and validated. This prevents a partial update from
     * ever advertising itself as current.
     */
    for file in &remote_manifest.files {
        let relative_path = safe_manifest_relative_path(&file.path)
            .ok_or_else(|| format!("Unsafe application path: {}", file.path))?;
        let staged_path = staging.join(relative_path);

        let metadata = fs::metadata(&staged_path)
            .map_err(|error| format!("Missing staged file {}: {error}", file.path))?;

        if !metadata.is_file() || metadata.len() != file.size {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!(
                "Staged file size did not match for {}.",
                file.path
            ));
        }

        let bytes = fs::read(&staged_path)
            .map_err(|error| format!("Unable to verify staged file {}: {error}", file.path))?;

        if sha256_hex(&bytes) != file.sha256.to_lowercase() {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!(
                "Staged file checksum did not match for {}.",
                file.path
            ));
        }
    }

    let manifest_bytes =
        serde_json::to_vec_pretty(&remote_manifest).map_err(|error| error.to_string())?;

    fs::write(staging.join(APP_MANIFEST_FILENAME), manifest_bytes)
        .map_err(|error| error.to_string())?;

    swap_verified_application(&staging,&remote_manifest)?;
    println!("Updated offline NAIADD application to production version {}.",remote_manifest.version);
    Ok(true)
}


fn trigger_app_update() -> bool {
    if APP_UPDATE_IN_PROGRESS
        .compare_exchange(
            false,
            true,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_err()
    {
        return false;
    }

    mark_app_update_started();

    thread::spawn(|| {
        match update_offline_app_from_production() {
            Ok(true) => {
                mark_app_update_finished("updated", None);
            }
            Ok(false) => {
                mark_app_update_finished("current", None);
            }
            Err(error) => {
                eprintln!(
                    "Immediate NAIADD production app update failed: {error}"
                );
                mark_app_update_finished(
                    "failed",
                    Some(error),
                );
            }
        }

        APP_UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    });

    true
}


fn status() -> HelperStatus {
    let (workspace_exists, workspace_writable) = ensure_workspace();

    HelperStatus {
        ok: true,
        helper: "NAIADD Offline Helper",
        version: HELPER_VERSION,
        workspace_path: WORKSPACE_PATH.to_string(),
        workspace_exists,
        workspace_writable,
        snapshot_exists: snapshot_path().is_file() || production_bundle_path().is_file(),
        production_bundle_version: 1,
        survey_archive_version: 1,
        submission_delivery_version: 1,
        offline_app_compatibility_epoch: read_local_app_manifest().map(|m|m.compatibility_epoch),
        offline_app_exists: app_path().join("index.html").is_file(),
        offline_app_url: format!("http://{API_ADDRESS}/"),
        offline_app_version: read_local_app_manifest()
            .map(|manifest| manifest.version),
        app_update_in_progress: APP_UPDATE_IN_PROGRESS.load(Ordering::SeqCst),
        last_app_update_result: read_status_slot(&LAST_APP_UPDATE_RESULT),
        last_app_update_error: read_status_slot(&LAST_APP_UPDATE_ERROR),
        last_app_update_at: read_status_slot(&LAST_APP_UPDATE_AT),
    }
}

fn write_response(
    mut stream: TcpStream,
    status_line: &str,
    content_type: &str,
    body: &[u8],
) {
    let headers = format!(
        "{status_line}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, PUT, POST, DELETE, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
         Connection: close\r\n\
         \r\n",
        body.len()
    );

    let _ = stream.write_all(headers.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_json_response(
    stream: TcpStream,
    status_line: &str,
    body: &str,
) {
    write_response(
        stream,
        status_line,
        "application/json; charset=utf-8",
        body.as_bytes(),
    );
}

fn content_length(headers: &str) -> usize {
    headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;

            if name.trim().eq_ignore_ascii_case("content-length") {
                value.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0)
}

fn read_http_request(
    stream: &mut TcpStream,
) -> Result<Vec<u8>, String> {
    let mut request = Vec::<u8>::new();
    let mut buffer = [0_u8; 8192];
    let mut expected_total: Option<usize> = None;

    loop {
        let bytes_read = stream
            .read(&mut buffer)
            .map_err(|error| {
                format!("Unable to read request: {error}")
            })?;

        if bytes_read == 0 {
            break;
        }

        request.extend_from_slice(&buffer[..bytes_read]);

        if request.len() > MAX_REQUEST_BYTES {
            return Err("Request is too large.".to_string());
        }

        if expected_total.is_none() {
            if let Some(position) = request
                .windows(4)
                .position(|window| window == b"\r\n\r\n")
            {
                let end = position + 4;
                let headers =
                    String::from_utf8_lossy(&request[..end]);

                expected_total = Some(
                    end.saturating_add(
                        content_length(&headers),
                    ),
                );
            }
        }

        if let Some(total) = expected_total {
            if request.len() >= total {
                request.truncate(total);
                break;
            }
        }
    }

    Ok(request)
}

fn request_body(request: &[u8]) -> &[u8] {
    if let Some(position) = request
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
    {
        &request[(position + 4)..]
    } else {
        &[]
    }
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "geojson" | "webmanifest" => {
            "application/json; charset=utf-8"
        }
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "avif" => "image/avif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "map" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn safe_app_file(url_path: &str) -> Option<PathBuf> {
    let relative=url_path.split('?').next()?.trim_start_matches('/');
    let root=app_path().canonicalize().ok()?;
    let candidate=if relative.is_empty(){root.join("index.html")}else{
        let rel=safe_manifest_relative_path(relative)?;
        let path=root.join(&rel);
        if path.is_file(){path}
        else if rel.extension().is_none() && !relative.contains('/') {root.join("index.html")}
        else{return None;}
    };
    let canonical=candidate.canonicalize().ok()?;
    // A junction or traversal must never expose the adjacent survey archives.
    if canonical.starts_with(&root) && canonical.is_file(){Some(canonical)}else{None}
}

fn naiadd_shield_url() -> String {
    let assets = app_path().join("assets");

    if let Ok(entries) = fs::read_dir(assets) {
        for entry in entries.flatten() {
            let path = entry.path();

            if !path.is_file() {
                continue;
            }

            let file_name = match path.file_name().and_then(|value| value.to_str()) {
                Some(value) => value,
                None => continue,
            };

            let lower = file_name.to_ascii_lowercase();

            if lower.starts_with("naiadd-shield-")
                && (lower.ends_with(".png")
                    || lower.ends_with(".webp")
                    || lower.ends_with(".jpg")
                    || lower.ends_with(".jpeg"))
            {
                return format!("/assets/{file_name}");
            }
        }
    }

    "/apple-touch-icon.png".to_string()
}

fn naiadd_login_background_urls() -> Vec<String> {
    let assets = app_path().join("assets");
    let mut backgrounds = Vec::new();

    if let Ok(entries) = fs::read_dir(assets) {
        for entry in entries.flatten() {
            let path = entry.path();

            if !path.is_file() {
                continue;
            }

            let file_name = match path.file_name().and_then(|value| value.to_str()) {
                Some(value) => value,
                None => continue,
            };

            let lower = file_name.to_ascii_lowercase();
            let is_image = lower.ends_with(".jpg")
                || lower.ends_with(".jpeg")
                || lower.ends_with(".png")
                || lower.ends_with(".webp")
                || lower.ends_with(".avif");

            if !is_image || lower.contains("naiadd-shield") {
                continue;
            }

            let large_enough = fs::metadata(&path)
                .map(|metadata| metadata.len() >= 150_000)
                .unwrap_or(false);

            if large_enough {
                backgrounds.push(format!("/assets/{file_name}"));
            }
        }
    }

    backgrounds.sort();
    backgrounds
}

fn serve_session_chooser(stream: TcpStream) {
    let offline_available = app_path().join("index.html").is_file();
    let shield_url = naiadd_shield_url();
    let backgrounds_json =
        serde_json::to_string(&naiadd_login_background_urls()).unwrap_or_else(|_| "[]".to_string());

    let offline_note = if offline_available {
        "Server is not contacted. Drafts will need to be submitted during an online session."
    } else {
        "The offline application is not installed on this workstation yet."
    };

    let offline_class = if offline_available {
        "session-choice offline"
    } else {
        "session-choice offline disabled"
    };

    let offline_aria = if offline_available { "false" } else { "true" };

    let body = format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>NAIADD — Choose Session</title>
  <style>
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0;
      min-height: 100%;
      font-family: Arial, Helvetica, sans-serif;
    }}
    body {{
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 34px;
      position: relative;
      overflow: hidden;
      color: white;
      background-color: #00121f;
      background-size: cover;
      background-position: 64% 40%;
      background-repeat: no-repeat;
    }}
    body::before {{
      content: "";
      position: absolute;
      inset: 0;
      background:
        linear-gradient(
          90deg,
          rgba(0, 18, 32, 0.94) 0%,
          rgba(0, 18, 32, 0.88) 9%,
          rgba(0, 18, 32, 0.68) 20%,
          rgba(0, 18, 32, 0.34) 42%,
          rgba(0, 18, 32, 0.12) 72%,
          rgba(0, 18, 32, 0.02) 100%
        ),
        radial-gradient(circle at 10% 50%, rgba(0, 0, 0, 0.18), transparent 30rem);
      pointer-events: none;
    }}
    .session-shell {{
      position: relative;
      z-index: 1;
      width: min(1420px, 100%);
      min-height: min(760px, calc(100vh - 68px));
      display: grid;
      grid-template-columns: minmax(0, 1fr) 470px;
      gap: 38px;
      align-items: center;
    }}
    .session-brand-panel {{
      display: grid;
      grid-template-columns: 347px minmax(0, 1fr);
      gap: 44px;
      align-items: center;
      min-width: 0;
    }}
    .session-shield-column {{
      display: flex;
      align-items: center;
      justify-content: center;
    }}
    .session-shield {{
      width: min(347px, 33vw);
      height: auto;
      object-fit: contain;
      filter:
        drop-shadow(0 24px 42px rgba(0, 0, 0, 0.62))
        drop-shadow(0 0 28px rgba(255, 130, 0, 0.18));
    }}
    .session-brand-copy {{ min-width: 0; color: white; }}
    .session-kicker {{
      margin: 0 0 0.8rem;
      color: #fb923c;
      font-size: 0.78rem;
      font-weight: 950;
      text-transform: uppercase;
      letter-spacing: 0.16em;
    }}
    .session-brand-copy h1 {{
      margin: 0;
      max-width: 560px;
      font-size: clamp(1.85rem, 2.65vw, 3.35rem);
      line-height: 1.08;
      font-weight: 900;
      letter-spacing: -0.025em;
      text-shadow: 0 10px 24px rgba(0, 0, 0, 0.48);
    }}
    .session-brand-copy > p:last-of-type {{
      margin: 22px 0 0;
      max-width: 560px;
      color: rgba(255, 255, 255, 0.92);
      font-size: clamp(0.98rem, 1.25vw, 1.2rem);
      font-weight: 650;
      line-height: 1.52;
      text-shadow: 0 8px 24px rgba(0, 0, 0, 0.48);
    }}
    .session-feature-list {{
      margin-top: 32px;
      display: grid;
      grid-template-columns: repeat(2, minmax(180px, max-content));
      gap: 13px 18px;
      align-items: center;
    }}
    .session-feature-pill {{
      display: inline-flex;
      align-items: center;
      gap: 10px;
      min-height: 45px;
      padding: 10px 20px;
      border-radius: 999px;
      color: white;
      font-size: 1rem;
      font-weight: 850;
      background: rgba(2, 6, 23, 0.28);
      border: 1.5px solid rgba(125, 211, 252, 0.72);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.24);
      backdrop-filter: blur(9px);
    }}
    .session-feature-pill:nth-child(1) {{ border-color: rgba(52, 211, 153, 0.86); }}
    .session-feature-pill:nth-child(2) {{ border-color: rgba(125, 211, 252, 0.82); }}
    .session-feature-pill:nth-child(3) {{
      border-color: rgba(251, 146, 60, 0.9);
      grid-column: 1 / span 2;
      width: fit-content;
    }}
    .session-panel {{
      border-radius: 26px;
      padding: 36px;
      background: linear-gradient(180deg, rgba(10, 18, 32, 0.52), rgba(15, 23, 42, 0.38));
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 34px 90px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(24px) saturate(180%);
      -webkit-backdrop-filter: blur(24px) saturate(180%);
    }}
    .session-panel-heading {{ margin-bottom: 22px; }}
    .session-panel-heading p {{
      margin: 0 0 8px;
      color: #fb923c;
      font-size: 0.76rem;
      font-weight: 950;
      letter-spacing: 0.15em;
    }}
    .session-panel-heading h2 {{
      margin: 0;
      font-size: 1.8rem;
      font-weight: 950;
      letter-spacing: -0.025em;
    }}
    .session-panel-heading span {{
      display: block;
      margin-top: 8px;
      color: rgba(255, 255, 255, 0.7);
      line-height: 1.45;
    }}
    .session-choices {{ display: grid; gap: 14px; }}
    .session-choice {{
      display: block;
      width: 100%;
      border-radius: 14px;
      padding: 20px;
      color: white;
      text-decoration: none;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 12px 26px rgba(15, 23, 42, 0.18);
      backdrop-filter: blur(10px);
      transition: transform 150ms ease, border-color 150ms ease, background 150ms ease;
    }}
    .session-choice:hover {{
      transform: translateY(-2px);
      border-color: rgba(96, 165, 250, 0.72);
      background: rgba(59, 130, 246, 0.15);
    }}
    .session-choice.offline {{ border-color: rgba(52, 211, 153, 0.38); }}
    .session-choice.offline:hover {{
      border-color: rgba(52, 211, 153, 0.82);
      background: rgba(16, 185, 129, 0.12);
    }}
    .session-choice.disabled {{ opacity: 0.48; pointer-events: none; }}
    .choice-kicker {{
      display: block;
      margin-bottom: 8px;
      color: #93c5fd;
      font-size: 0.74rem;
      font-weight: 950;
      text-transform: uppercase;
      letter-spacing: 0.13em;
    }}
    .offline .choice-kicker {{ color: #86efac; }}
    .session-choice h3 {{ margin: 0; font-size: 1.32rem; font-weight: 950; }}
    .session-choice p {{
      margin: 9px 0 0;
      color: rgba(255, 255, 255, 0.78);
      font-size: 0.93rem;
      font-weight: 650;
      line-height: 1.48;
    }}
    .choice-action {{ display: block; margin-top: 16px; font-weight: 900; }}
    .session-footnote {{
      margin: 22px auto 0;
      max-width: 360px;
      color: rgba(255, 255, 255, 0.72);
      font-size: 0.92rem;
      font-weight: 650;
      line-height: 1.45;
      text-align: center;
    }}
    @media (max-width: 1180px) {{
      .session-shell {{ grid-template-columns: 1fr; gap: 24px; }}
      .session-brand-panel {{ grid-template-columns: 270px minmax(0, 1fr); }}
      .session-shield {{ width: 270px; }}
      .session-panel {{ width: min(520px, 100%); justify-self: center; }}
    }}
    @media (max-width: 760px) {{
      body {{ padding: 16px; background-position: 60% 38%; overflow: auto; }}
      .session-shell {{ min-height: auto; }}
      .session-brand-panel {{ grid-template-columns: 1fr; gap: 18px; text-align: center; }}
      .session-shield {{ width: 198px; max-width: 62vw; }}
      .session-brand-copy h1 {{ margin: 0 auto; font-size: clamp(1.8rem, 7.7vw, 2.75rem); }}
      .session-brand-copy > p:last-of-type {{ margin: 16px auto 0; font-size: 0.94rem; }}
      .session-feature-list {{ grid-template-columns: 1fr; justify-items: center; margin-top: 22px; }}
      .session-feature-pill, .session-feature-pill:nth-child(3) {{
        grid-column: auto;
        width: min(280px, 100%);
        justify-content: center;
      }}
      .session-panel {{ padding: 22px; border-radius: 22px; }}
    }}
    @media (max-width: 460px) {{
      .session-feature-list {{ display: none; }}
      .session-panel {{ padding: 18px; }}
    }}
  </style>
</head>
<body>
  <main class="session-shell">
    <section class="session-brand-panel">
      <div class="session-shield-column">
        <img class="session-shield" src="{shield}" alt="NAIADD shield">
      </div>
      <div class="session-brand-copy">
        <p class="session-kicker">NAIADD</p>
        <h1>Nongame Aquatic Invertebrate Assessment and Distribution Database</h1>
        <p>
          A Virginia Department of Wildlife Resources platform for the
          collection, management, analysis, and distribution of nongame aquatic
          invertebrate observations.
        </p>
        <div class="session-feature-list">
          <div class="session-feature-pill">Offline Drafts</div>
          <div class="session-feature-pill">Field Collection</div>
          <div class="session-feature-pill">Choose Your Session</div>
        </div>
      </div>
    </section>

    <section class="session-panel">
      <div class="session-panel-heading">
        <p>SESSION MODE</p>
        <h2>Open NAIADD</h2>
        <span>Choose how you want to work on this workstation.</span>
      </div>
      <div class="session-choices">
        <a class="session-choice" href="{online}">
          <span class="choice-kicker">Connected</span>
          <h3>Online Session</h3>
          <p>Open the current production application with server authentication and connected services.</p>
          <span class="choice-action">Open Online NAIADD →</span>
        </a>
        <a class="{offline_class}" href="{offline}" aria-disabled="{offline_aria}">
          <span class="choice-kicker">Workstation</span>
          <h3>Offline Session</h3>
          <p>{offline_note}</p>
          <span class="choice-action">Open Offline NAIADD →</span>
        </a>
      </div>
      <p class="session-footnote">
        Offline Session stays isolated from the server even when this computer has an internet connection.
      </p>
    </section>
  </main>

  <script>
    const backgrounds = {backgrounds};
    if (backgrounds.length > 0) {{
      const selected = backgrounds[Math.floor(Math.random() * backgrounds.length)];
      const preload = new Image();
      preload.onload = () => {{
        document.body.style.backgroundImage = `url("${{selected}}")`;
      }};
      preload.src = selected;
    }}
  </script>
</body>
</html>"#,
        online = PRODUCTION_LAUNCH_URL,
        offline = LOCAL_LAUNCH_URL,
        offline_class = offline_class,
        offline_aria = offline_aria,
        offline_note = offline_note,
        shield = shield_url,
        backgrounds = backgrounds_json,
    );

    write_response(
        stream,
        "HTTP/1.1 200 OK",
        "text/html; charset=utf-8",
        body.as_bytes(),
    );
}

fn serve_app(stream: TcpStream, url_path: &str) {
    let Some(file)=safe_app_file(url_path) else {
        write_json_response(stream,"HTTP/1.1 404 Not Found",r#"{"ok":false,"error":"Offline application resource not found."}"#);
        return;
    };

    match fs::read(&file) {
        Ok(bytes) => write_response(
            stream,
            "HTTP/1.1 200 OK",
            content_type_for(&file),
            &bytes,
        ),
        Err(error) => write_json_response(
            stream,
            "HTTP/1.1 500 Internal Server Error",
            &format!(
                r#"{{"ok":false,"error":{}}}"#,
                serde_json::to_string(&error.to_string()).unwrap()
            ),
        ),
    }
}

fn serve_json_file(
    stream: TcpStream,
    path: PathBuf,
    missing_message: &str,
) {
    if !path.is_file() {
        write_json_response(
            stream,
            "HTTP/1.1 404 Not Found",
            &format!(
                r#"{{"ok":false,"error":{}}}"#,
                serde_json::to_string(missing_message).unwrap()
            ),
        );
        return;
    }

    match fs::read(&path) {
        Ok(bytes) => write_response(
            stream,
            "HTTP/1.1 200 OK",
            "application/json; charset=utf-8",
            &bytes,
        ),
        Err(error) => write_json_response(
            stream,
            "HTTP/1.1 500 Internal Server Error",
            &format!(
                r#"{{"ok":false,"error":{}}}"#,
                serde_json::to_string(&error.to_string()).unwrap()
            ),
        ),
    }
}

// Permanent, content-addressed JSON archives modeled on VADMA's helper.
static SURVEY_ARCHIVE_LOCK: Mutex<()> = Mutex::new(());

fn invalid_archive(reason: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, reason)
}

fn archive_id(value: &Value, field: &str) -> std::io::Result<String> {
    let id = value.get(field).and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty()).ok_or_else(|| invalid_archive("Missing archive identifier"))?;
    Ok(sha256_hex(id.as_bytes()))
}

fn atomic_json_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| invalid_archive("Missing archive directory"))?;
    fs::create_dir_all(parent)?;
    let temp = path.with_extension("tmp");
    let mut file = OpenOptions::new().create(true).truncate(true).write(true).open(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    // Keep the old final file until a complete replacement is ready.
    fs::rename(&temp, path)
}

fn production_bundle_path() -> PathBuf {
    workspace_path().join(PRODUCTION_BUNDLE_FILENAME)
}

// The snapshot key is never written to the bundle or metadata. Keeping a key
// entry per authenticated ciphertext fingerprint preserves the previous bundle
// even if publication rotates the snapshot key and a new commit fails.
fn production_key_entry(fingerprint: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(WINDOWS_SNAPSHOT_KEY_SERVICE, &format!("production-{}", sha256_hex(fingerprint.as_bytes())))
        .map_err(|error| error.to_string())
}

fn read_production_bundle() -> Result<Value, String> {
    let bytes = fs::read(production_bundle_path()).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn encrypted_envelope_matches(text: &str, expected_hmac: Option<&str>) -> bool {
    let value: Value = match serde_json::from_str(text) { Ok(v) => v, Err(_) => return false };
    let format = value["format"].as_str().unwrap_or("");
    let valid = ["NAIADD_AES_256_CBC_HMAC_SHA256_V1","naiadd_AES_256_CBC_HMAC_SHA256_V1","VADMA_AES_256_CBC_HMAC_SHA256_V1"].contains(&format)
        && ["iv","ciphertext","hmac"].iter().all(|key| value[*key].as_str().map(|s| !s.is_empty()).unwrap_or(false));
    valid && expected_hmac.map(|h| value["hmac"].as_str()==Some(h)).unwrap_or(true)
}
fn merge_production_bundle(incoming: &Value, previous: Option<&Value>) -> Result<Value, String> {
    let meta = &incoming["meta"];
    let required = ["version", "snapshotHmac", "indexHmac", "publishedCheckedAt", "dataRevision"];
    if incoming["format"] != "NAIADD_PRODUCTION_BUNDLE_V1" ||
        required.iter().any(|key| meta[*key].as_str().map(str::is_empty).unwrap_or(true)) ||
        incoming["overlay"].as_str().map(str::is_empty).unwrap_or(true) {
        return Err("Incomplete production bundle.".into());
    }
    if let Some(old) = previous {
        if old["meta"]["publishedCheckedAt"].as_str().unwrap_or("") > meta["publishedCheckedAt"].as_str().unwrap_or("") {
            return Err("A newer production bundle is already stored. Refresh and retry.".into());
        }
    }
    let base = incoming["snapshot"].as_str().filter(|v| !v.is_empty());
    let index = incoming["index"].as_str().filter(|v| !v.is_empty());
    let (base, index) = match (base, index) {
        (Some(base), Some(index)) => (base, index),
        (None, None) => {
            let old = previous.ok_or("No matching workstation base snapshot. Run Sync Database from the dashboard.")?;
            if old["meta"]["snapshotHmac"] != meta["snapshotHmac"] || old["meta"]["indexHmac"] != meta["indexHmac"] {
                return Err("Workstation base differs from the browser. Run Sync Database from the dashboard.".into());
            }
            (old["snapshot"].as_str().ok_or("Missing prior snapshot")?, old["index"].as_str().ok_or("Missing prior index")?)
        }
        _ => return Err("Snapshot and index must be supplied together.".into()),
    };
    if !encrypted_envelope_matches(base,meta["snapshotHmac"].as_str()) ||
       !encrypted_envelope_matches(index,meta["indexHmac"].as_str()) ||
       !encrypted_envelope_matches(incoming["overlay"].as_str().unwrap_or(""),None) {
        return Err("Encrypted production components do not match the manifest.".into());
    }
    Ok(serde_json::json!({"format":"NAIADD_PRODUCTION_BUNDLE_V1","meta":meta,
        "snapshot":base,"index":index,"overlay":incoming["overlay"]}))
}

fn save_production_bundle(stream: TcpStream, request: &[u8]) {
    let _guard = SURVEY_ARCHIVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let result = (|| -> Result<bool,String> {
        let input: Value = serde_json::from_slice(request_body(request)).map_err(|e| e.to_string())?;
        let key = input["snapshotKey"].as_str().filter(|k| k.len()==128 && k.chars().all(|c| c.is_ascii_hexdigit()))
            .ok_or("Invalid snapshot key.")?;
        let previous = read_production_bundle().ok();
        let bundle = merge_production_bundle(&input, previous.as_ref())?;
        let fingerprint = bundle["meta"]["snapshotHmac"].as_str().ok_or("Missing snapshot fingerprint.")?;
        production_key_entry(fingerprint)?.set_password(key).map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(&bundle).map_err(|e| e.to_string())?;
        // The old complete bundle is still usable until the atomic rename.
        atomic_json_write(&production_bundle_path(), &bytes).map_err(|e| e.to_string())?;
        // Keep existing snapshot artifacts synchronized for legacy tools.
        // They are not the authoritative restore source for the modern app.
        let compatibility = (|| -> Result<(),String> {
            let legacy = read_json(&snapshot_meta_path());
            let matching = legacy.as_ref().map(|old|
                old["snapshotHmac"] == bundle["meta"]["snapshotHmac"] &&
                old["indexHmac"] == bundle["meta"]["indexHmac"]
            ).unwrap_or(false) && snapshot_path().is_file() && snapshot_index_path().is_file();
            if !matching {
                atomic_json_write(&snapshot_path(), bundle["snapshot"].as_str().unwrap_or("").as_bytes()).map_err(|e| e.to_string())?;
                atomic_json_write(&snapshot_index_path(), bundle["index"].as_str().unwrap_or("").as_bytes()).map_err(|e| e.to_string())?;
            }
            save_windows_snapshot_key(key)?;
            atomic_json_write(&snapshot_meta_path(), &serde_json::to_vec(&bundle["meta"]).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            Ok(())
        })();
        Ok(compatibility.is_ok())
    })();
    match result {
        Ok(legacy) => write_json_response(stream, "HTTP/1.1 200 OK", &serde_json::json!({"ok":true,"legacyFilesSynced":legacy}).to_string()),
        Err(error) => write_json_response(stream, "HTTP/1.1 500 Internal Server Error", &serde_json::json!({"ok":false,"error":error}).to_string()),
    }
}

fn serve_production_info(stream: TcpStream, key_only: bool) {
    if !production_bundle_path().is_file() {
        write_json_response(stream, "HTTP/1.1 404 Not Found", r#"{"ok":false,"error":"No production bundle"}"#);
        return;
    }
    let result = (|| -> Result<Value,String> {
        let bundle = read_production_bundle()?;
        if !key_only { return Ok(bundle["meta"].clone()); }
        let fingerprint = bundle["meta"]["snapshotHmac"].as_str().ok_or("Missing snapshot fingerprint.")?;
        let key = production_key_entry(fingerprint)?.get_password().map_err(|e| e.to_string())?;
        Ok(serde_json::json!({"snapshotKey":key,"snapshotHmac":fingerprint}))
    })();
    match result {
        Ok(value) => write_json_response(stream, "HTTP/1.1 200 OK", &value.to_string()),
        Err(error) => write_json_response(stream, "HTTP/1.1 500 Internal Server Error", &serde_json::json!({"ok":false,"error":error}).to_string()),
    }
}

#[cfg(test)]
mod production_bundle_tests {
    use super::*;
    fn envelope(hash: &str) -> String {
        serde_json::json!({"format":"NAIADD_AES_256_CBC_HMAC_SHA256_V1","iv":"fixture","ciphertext":"fixture","hmac":hash}).to_string()
    }
    fn fixture(stamp: &str) -> Value {
        serde_json::json!({"format":"NAIADD_PRODUCTION_BUNDLE_V1",
            "meta":{"version":"v1","snapshotHmac":"base-hash","indexHmac":"index-hash",
                "publishedCheckedAt":stamp,"dataRevision":"revision"},
            "snapshot":envelope("base-hash"),"index":envelope("index-hash"),"overlay":envelope("overlay-hash"),
            "snapshotKey":"not-persisted"})
    }
    #[test]
    fn bundle_does_not_persist_secret_and_reuses_matching_base() {
        let initial = merge_production_bundle(&fixture("2027-01-01"),None).unwrap();
        assert!(initial.get("snapshotKey").is_none());
        let mut next = fixture("2027-01-02");
        next.as_object_mut().unwrap().remove("snapshot");
        next.as_object_mut().unwrap().remove("index");
        next["overlay"] = serde_json::json!(envelope("new-overlay-hash"));
        let updated = merge_production_bundle(&next,Some(&initial)).unwrap();
        assert_eq!(updated["snapshot"],serde_json::json!(envelope("base-hash")));
        assert_eq!(updated["overlay"],serde_json::json!(envelope("new-overlay-hash")));
        next["meta"]["indexHmac"] = serde_json::json!("wrong");
        assert!(merge_production_bundle(&next,Some(&initial)).is_err());
    }
    #[test]
    fn partial_or_older_bundle_does_not_replace_last_complete_bundle() {
        let previous = merge_production_bundle(&fixture("2027-01-02"),None).unwrap();
        assert!(merge_production_bundle(&fixture("2027-01-01"),Some(&previous)).is_err());
        let mut next = fixture("2027-01-03");
        next.as_object_mut().unwrap().remove("index");
        assert!(merge_production_bundle(&next,Some(&previous)).is_err());
        assert_eq!(previous["overlay"],serde_json::json!(envelope("overlay-hash")));
    }
}

fn archive_json(dir: PathBuf, value: &Value) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(value)?;
    let target = dir.join(format!("{}.json", sha256_hex(&bytes)));
    if target.exists() { return Ok(()); }
    atomic_json_write(&target, &bytes)
}

fn archive_survey_state(value: &Value) -> std::io::Result<()> {
    if value["format"] != "NAIADD_OFFLINE_USER_STATE_V1" {
        return Err(invalid_archive("Invalid survey-state format"));
    }
    let uid = archive_id(value, "uid")?;
    let data = &value["data"];
    let drafts = data["drafts"].as_array().ok_or_else(|| invalid_archive("Missing drafts"))?;
    for session in drafts.iter().chain(data.get("activeSession").filter(|v| !v.is_null())) {
        if session["ownerUid"] != value["uid"] { return Err(invalid_archive("Survey owner mismatch")); }
        let id = archive_id(session, "id")?;
        archive_json(workspace_path().join("Drafts").join(&uid).join(id), session)?;
    }
    Ok(())
}

fn user_survey_state_path(uid: &str) -> PathBuf {
    workspace_path().join("SurveyState").join(format!("{}.json", sha256_hex(uid.as_bytes())))
}

fn read_json(path: &Path) -> Option<Value> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn saved_workstation_uid() -> Option<String> {
    let value = read_json(&user_profile_path())?;
    if value["format"] != "NAIADD_OFFLINE_USER_PROFILE_V1" { return None; }
    let uid = value["uid"].as_str()?;
    if value["profile"]["uid"].as_str() != Some(uid) { return None; }
    Some(uid.to_owned())
}

fn stored_survey_state(uid: &str) -> Option<Value> {
    read_json(&user_survey_state_path(uid))
        .filter(|v| v["uid"].as_str() == Some(uid))
        .or_else(|| read_json(&survey_state_path()).filter(|v| v["uid"].as_str() == Some(uid)))
}

fn active_timestamp(package: &Value) -> &str {
    package["data"]["activeUpdatedAt"].as_str()
        .or_else(|| package["updatedAt"].as_str()).unwrap_or("")
}

fn session_timestamp(session: &Value) -> &str {
    session["updatedAt"].as_str().unwrap_or("")
}

// Merge states rather than replacing them. A delayed outbox from another
// browser origin can archive older versions without erasing newer drafts.
fn merge_survey_packages(old: &Value, incoming: &Value) -> Value {
    let uid = incoming["uid"].as_str().unwrap_or("");
    let mut deleted: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for package in [old, incoming] {
        if let Some(markers) = package["data"]["deletedDrafts"].as_object() {
            for (id, date) in markers {
                if let Some(date) = date.as_str() {
                    if deleted.get(id).map_or(true, |previous| date > previous.as_str()) {
                        deleted.insert(id.clone(), date.to_owned());
                    }
                }
            }
        }
    }
    let mut drafts: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    for package in [old, incoming] {
        if package["uid"].as_str() != Some(uid) { continue; }
        let data = &package["data"];
        let listed = data["drafts"].as_array().into_iter().flatten();
        for session in listed.chain(data.get("activeSession").filter(|v| !v.is_null())) {
            if session["ownerUid"].as_str() != Some(uid) { continue; }
            let Some(id) = session["id"].as_str().filter(|id| !id.is_empty()) else { continue; };
            let date = session_timestamp(session);
            if deleted.get(id).is_some_and(|deleted_at| deleted_at.as_str() >= date) { continue; }
            if drafts.get(id).map_or(true, |previous| date > session_timestamp(previous)) {
                drafts.insert(id.to_owned(), session.clone());
            }
        }
    }

    let pointer = if active_timestamp(incoming) >= active_timestamp(old) { incoming } else { old };
    let active = pointer["data"]["activeSession"]["id"].as_str()
        .and_then(|id| drafts.get(id)).cloned().unwrap_or(Value::Null);
    let active_updated_at = active_timestamp(pointer);
    let mut sessions: Vec<Value> = drafts.into_values().collect();
    sessions.sort_by(|a, b| session_timestamp(b).cmp(session_timestamp(a)));
    serde_json::json!({
        "format": "NAIADD_OFFLINE_USER_STATE_V1",
        "uid": uid,
        "updatedAt": incoming["updatedAt"],
        "data": {
            "drafts": sessions,
            "activeSession": active,
            "activeUpdatedAt": active_updated_at,
            "deletedDrafts": deleted
        }
    })
}

#[cfg(test)]
mod survey_archive_tests {
    use super::*;

    fn stamp(n: u8) -> String { format!("2027-01-01T00:00:{n:02}.000Z") }
    fn draft(id: &str, n: u8) -> Value {
        serde_json::json!({"id":id,"ownerUid":"test","updatedAt":stamp(n),"specimens":[{"Quantity":1}]})
    }
    fn package(drafts: Vec<Value>, active: Value, n: u8, deleted: Value) -> Value {
        serde_json::json!({"format":"NAIADD_OFFLINE_USER_STATE_V1","uid":"test","updatedAt":stamp(n),
            "data":{"drafts":drafts,"activeSession":active,"activeUpdatedAt":stamp(n),"deletedDrafts":deleted}})
    }

    #[test]
    fn stale_state_does_not_replace_fresh_drafts() {
        let newer = draft("a", 3);
        let older = draft("a", 1);
        let current = package(vec![newer.clone()], newer.clone(), 3, serde_json::json!({}));
        let delayed = package(vec![older.clone(), draft("b", 2)], older, 1, serde_json::json!({}));
        let merged = merge_survey_packages(&current, &delayed);
        assert_eq!(merged["data"]["drafts"].as_array().unwrap().len(), 2);
        assert_eq!(merged["data"]["activeSession"], newer);
    }

    #[test]
    fn deletion_wins_over_stale_backup() {
        let old = draft("a", 1);
        let deleted = package(vec![], Value::Null, 2, serde_json::json!({"a":stamp(2)}));
        let delayed = package(vec![old.clone()], old, 1, serde_json::json!({}));
        let merged = merge_survey_packages(&deleted, &delayed);
        assert!(merged["data"]["drafts"].as_array().unwrap().is_empty());
        assert!(merged["data"]["activeSession"].is_null());
    }

    fn delivery_fixture(state: &str, n: u8) -> Value {
        let id = format!("SUB_NAIADD_{}", "a".repeat(64));
        let submission = serde_json::json!({"schemaVersion":1,
            "metadata":{"submissionId":id.clone(),"ownerUid":"test","submittedByUid":"test",
            "collectionId":"COL-001","specimenFormType":"quads"},
            "payload":{"location":{},"survey":{},"specimens":[{"Quantity":3}]}});
        let remote = if state == "confirmed" { submission.clone() } else { Value::Null };
        serde_json::json!({"id":id,"uid":"test","sessionId":"test-session","submission":submission,
            "state":state,"updatedAt":stamp(n),"attempts":0,"nextAttemptAt":0,
            "confirmedAt":if state == "confirmed" { Some(stamp(n)) } else { None },
            "remoteSubmission":remote,"lastError":null})
    }

    #[test]
    fn delivery_receipts_are_terminal_and_owner_scoped() {
        let confirmed = delivery_fixture("confirmed", 2);
        let pending = delivery_fixture("pending", 9);
        assert!(valid_delivery(&confirmed, "test"));
        assert!(!valid_delivery(&confirmed, "another-user"));
        assert_eq!(merge_delivery_record(&confirmed, &pending).unwrap(), confirmed);
        assert_eq!(merge_delivery_record(&pending, &confirmed).unwrap()["state"], "confirmed");
    }

    #[test]
    fn delivery_payload_conflicts_do_not_replace_records() {
        let original = delivery_fixture("pending", 1);
        let mut changed = delivery_fixture("pending", 2);
        changed["submission"]["payload"]["specimens"][0]["Quantity"] = serde_json::json!(7);
        assert!(merge_delivery_record(&original, &changed).is_err());
    }

    #[test]
    fn archive_versions_are_immutable_and_identical_content_is_deduplicated() {
        let dir = std::env::temp_dir().join(format!("naiadd-archive-test-{}-{}", std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        let first = draft("a", 1);
        let second = draft("a", 2);
        archive_json(dir.clone(), &first).unwrap();
        archive_json(dir.clone(), &first).unwrap();
        archive_json(dir.clone(), &second).unwrap();
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        let current = dir.join("state.json");
        atomic_json_write(&current, b"old").unwrap();
        atomic_json_write(&current, b"new").unwrap();
        assert_eq!(fs::read(&current).unwrap(), b"new");
        fs::remove_dir_all(dir).unwrap();
    }
}

fn save_survey_state(stream: TcpStream, request: &[u8]) {
    let result = (|| -> std::io::Result<()> {
        let _guard = SURVEY_ARCHIVE_LOCK.lock().map_err(|_| std::io::Error::other("Archive lock failed"))?;
        let value: Value = serde_json::from_slice(request_body(request))?;
        let uid = value["uid"].as_str().ok_or_else(|| invalid_archive("Missing survey owner"))?;
        if saved_workstation_uid().as_deref() != Some(uid) {
            return Err(invalid_archive("Survey user does not match workstation profile"));
        }
        archive_survey_state(&value)?;
        let merged = match stored_survey_state(uid) {
            Some(old) => {
                // Capture legacy drafts before their first state replacement.
                archive_survey_state(&old)?;
                merge_survey_packages(&old, &value)
            },
            None => merge_survey_packages(&Value::Null, &value),
        };
        let bytes = serde_json::to_vec_pretty(&merged)?;
        // Legacy unqualified GET now reads this user's state. Leave the old
        // single-user state file untouched so we cannot overwrite another
        // account's pre-modernization data.
        atomic_json_write(&user_survey_state_path(uid), &bytes)
    })();
    match result {
        Ok(()) => write_json_response(stream, "HTTP/1.1 200 OK", r#"{"ok":true,"saved":true,"archived":true}"#),
        Err(error) => {
            eprintln!("Survey-state archive failed: {error}");
            write_json_response(stream, "HTTP/1.1 500 Internal Server Error", r#"{"ok":false,"error":"Survey-state archive failed"}"#);
        }
    }
}

fn serve_user_survey_state(stream: TcpStream, url_path: &str) {
    let uid = reqwest::Url::parse(&format!("http://127.0.0.1{url_path}")).ok()
        .and_then(|url| url.query_pairs().find(|(key, _)| key == "uid").map(|(_, value)| value.into_owned()));
    let Some(uid) = uid.filter(|uid| !uid.trim().is_empty() && uid.len() <= 1024) else {
        write_json_response(stream, "HTTP/1.1 400 Bad Request", r#"{"ok":false,"error":"Missing survey user"}"#);
        return;
    };
    if saved_workstation_uid().as_deref() != Some(uid.as_str()) {
        write_json_response(stream, "HTTP/1.1 403 Forbidden", r#"{"ok":false,"error":"Survey user does not match workstation profile"}"#);
        return;
    }
    let _guard = match SURVEY_ARCHIVE_LOCK.lock() {
        Ok(guard) => guard,
        Err(_) => { write_json_response(stream, "HTTP/1.1 500 Internal Server Error", r#"{"ok":false,"error":"Archive lock failed"}"#); return; }
    };
    match stored_survey_state(&uid) {
        Some(state) => write_json_response(stream, "HTTP/1.1 200 OK", &state.to_string()),
        None => write_json_response(stream, "HTTP/1.1 404 Not Found", r#"{"ok":false,"error":"No offline state for this user"}"#),
    }
}

fn save_submission_archive(stream: TcpStream, request: &[u8]) {
    let result = (|| -> std::io::Result<()> {
        let _guard = SURVEY_ARCHIVE_LOCK.lock().map_err(|_| std::io::Error::other("Archive lock failed"))?;
        let value: Value = serde_json::from_slice(request_body(request))?;
        let metadata = &value["metadata"];
        let owner = metadata["ownerUid"].as_str().ok_or_else(|| invalid_archive("Missing submission owner"))?;
        if saved_workstation_uid().as_deref() != Some(owner) {
            return Err(invalid_archive("Submission user does not match workstation profile"));
        }
        let uid = archive_id(metadata, "ownerUid")?;
        let id = archive_id(metadata, "submissionId")?;
        if metadata["ownerUid"] != metadata["submittedByUid"] {
            return Err(invalid_archive("Submission owner mismatch"));
        }
        if !value["payload"].is_object() || value["schemaVersion"] != 1 {
            return Err(invalid_archive("Invalid submission archive"));
        }
        archive_json(workspace_path().join("Submissions").join(uid).join(id), &value)
    })();
    match result {
        Ok(()) => write_json_response(stream, "HTTP/1.1 200 OK", r#"{"ok":true,"archived":true}"#),
        Err(error) => {
            eprintln!("Submission archive failed: {error}");
            write_json_response(stream, "HTTP/1.1 500 Internal Server Error", r#"{"ok":false,"error":"Submission archive failed"}"#);
        }
    }
}

// The local delivery queue is independent of the draft list. Each user and
// delivery ID has its own atomic record; confirmed receipts cannot be reset by
// a stale browser. Immutable submission packages use the Phase 1 archive.
fn delivery_dir(uid: &str) -> PathBuf {
    workspace_path().join("SubmissionDelivery").join(sha256_hex(uid.as_bytes()))
}

fn same_delivery_payload(a: &Value, b: &Value) -> bool {
    let fields = ["ownerUid", "submittedByUid", "collectionId", "specimenFormType"];
    fields.iter().all(|field| a["metadata"][*field] == b["metadata"][*field])
        && a["payload"] == b["payload"]
}

fn valid_delivery(record: &Value, uid: &str) -> bool {
    let submission = &record["submission"];
    let metadata = &submission["metadata"];
    let id = record["id"].as_str().unwrap_or("");
    let valid_id = id.strip_prefix("SUB_NAIADD_").map(|hash| {
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }).unwrap_or(false);
    record["uid"].as_str() == Some(uid)
        && valid_id
        && record["sessionId"].is_string()
        && record["updatedAt"].is_string()
        && record["nextAttemptAt"].is_number()
        && record["attempts"].as_u64().is_some()
        && submission["schemaVersion"] == 1
        && metadata["submissionId"].as_str() == Some(id)
        && metadata["ownerUid"].as_str() == Some(uid)
        && metadata["submittedByUid"].as_str() == Some(uid)
        && metadata["collectionId"].is_string()
        && submission["payload"]["specimens"].is_array()
        && matches!(record["state"].as_str(), Some("pending" | "blocked" | "confirmed"))
        && (record["state"] != "confirmed" || (
            record["confirmedAt"].is_string() &&
            same_delivery_payload(submission, &record["remoteSubmission"])
        ))
}

fn merge_delivery_record(old: &Value, incoming: &Value) -> std::io::Result<Value> {
    if old["id"] != incoming["id"] || old["uid"] != incoming["uid"]
        || !same_delivery_payload(&old["submission"], &incoming["submission"]) {
        return Err(invalid_archive("Different queued survey for the same Collection ID"));
    }
    if old["state"] == "confirmed" ||
        (incoming["state"] != "confirmed" && old["updatedAt"].as_str() >= incoming["updatedAt"].as_str()) {
        return Ok(old.clone());
    }
    let mut next = incoming.clone();
    next["submission"] = old["submission"].clone();
    next["sessionId"] = old["sessionId"].clone();
    Ok(next)
}

fn save_delivery_record(stream: TcpStream, request: &[u8]) {
    let result = (|| -> std::io::Result<Value> {
        let _guard = SURVEY_ARCHIVE_LOCK.lock().map_err(|_| invalid_archive("Archive lock failed"))?;
        let incoming: Value = serde_json::from_slice(request_body(request))?;
        let uid = incoming["uid"].as_str().ok_or_else(|| invalid_archive("Missing delivery user"))?;
        if saved_workstation_uid().as_deref() != Some(uid) || !valid_delivery(&incoming, uid) {
            return Err(invalid_archive("Invalid delivery or workstation owner mismatch"));
        }
        let submission = &incoming["submission"];
        let metadata = &submission["metadata"];
        archive_json(workspace_path().join("Submissions")
            .join(archive_id(metadata, "ownerUid")?).join(archive_id(metadata, "submissionId")?), submission)?;
        let path = delivery_dir(uid).join(format!("{}.json", archive_id(&incoming, "id")?));
        let merged = if path.exists() {
            let old = read_json(&path).ok_or_else(|| invalid_archive("Existing delivery record is unreadable"))?;
            if !valid_delivery(&old, uid) { return Err(invalid_archive("Invalid existing delivery record")); }
            merge_delivery_record(&old, &incoming)?
        } else { incoming };
        atomic_json_write(&path, &serde_json::to_vec_pretty(&merged)?)?;
        Ok(merged)
    })();
    match result {
        Ok(record) => write_json_response(stream, "HTTP/1.1 200 OK",
            &serde_json::json!({"version":1,"record":record}).to_string()),
        Err(error) => {
            eprintln!("Delivery record backup failed: {error}");
            write_json_response(stream, "HTTP/1.1 409 Conflict", r#"{"ok":false,"error":"Delivery record could not be saved"}"#);
        }
    }
}

fn serve_delivery_records(stream: TcpStream, url_path: &str) {
    let result = (|| -> std::io::Result<Value> {
        let uid = reqwest::Url::parse(&format!("http://127.0.0.1{url_path}")).ok()
            .and_then(|url| url.query_pairs().find(|(key, _)| key == "uid").map(|(_, value)| value.into_owned()))
            .filter(|uid| !uid.trim().is_empty() && uid.len() <= 1024)
            .ok_or_else(|| invalid_archive("Missing delivery user"))?;
        if saved_workstation_uid().as_deref() != Some(uid.as_str()) {
            return Err(invalid_archive("Delivery user does not match workstation profile"));
        }
        let _guard = SURVEY_ARCHIVE_LOCK.lock().map_err(|_| invalid_archive("Archive lock failed"))?;
        let dir = delivery_dir(&uid);
        let mut records = Vec::new();
        if dir.exists() {
            for entry in fs::read_dir(dir)? {
                let path = entry?.path();
                if path.extension().and_then(|v| v.to_str()) != Some("json") { continue; }
                let record = read_json(&path).ok_or_else(|| invalid_archive("Unreadable delivery record"))?;
                if !valid_delivery(&record, &uid) { return Err(invalid_archive("Invalid delivery record")); }
                records.push(record);
            }
        }
        Ok(serde_json::json!({"version":1,"uid":uid,"records":records}))
    })();
    match result {
        Ok(body) => write_json_response(stream, "HTTP/1.1 200 OK", &body.to_string()),
        Err(error) => {
            eprintln!("Delivery record recovery failed: {error}");
            write_json_response(stream, "HTTP/1.1 403 Forbidden", r#"{"ok":false,"error":"Delivery records unavailable"}"#);
        }
    }
}

fn save_json_file(
    stream: TcpStream,
    request: &[u8],
    final_path: PathBuf,
    file_name: &str,
) {
    let (_, writable) = ensure_workspace();

    if !writable {
        write_json_response(
            stream,
            "HTTP/1.1 500 Internal Server Error",
            r#"{"ok":false,"error":"C:\\TSE\\NAIADD is not writable."}"#,
        );
        return;
    }

    let body = request_body(request);

    if body.is_empty() {
        write_json_response(
            stream,
            "HTTP/1.1 400 Bad Request",
            r#"{"ok":false,"error":"Request body is empty."}"#,
        );
        return;
    }

    if serde_json::from_slice::<serde_json::Value>(body).is_err() {
        write_json_response(
            stream,
            "HTTP/1.1 400 Bad Request",
            r#"{"ok":false,"error":"Payload is not valid JSON."}"#,
        );
        return;
    }

    let temp_path = workspace_path().join(format!("{file_name}.tmp"));

    let save_result = fs::write(&temp_path, body).and_then(|_| {
        if final_path.exists() {
            fs::remove_file(&final_path)?;
        }

        fs::rename(&temp_path, &final_path)
    });

    match save_result {
        Ok(_) => write_json_response(
            stream,
            "HTTP/1.1 200 OK",
            r#"{"ok":true,"saved":true}"#,
        ),
        Err(error) => {
            let _ = fs::remove_file(&temp_path);

            write_json_response(
                stream,
                "HTTP/1.1 500 Internal Server Error",
                &format!(
                    r#"{{"ok":false,"error":{}}}"#,
                    serde_json::to_string(&error.to_string()).unwrap()
                ),
            );
        }
    }
}


fn serve_binary_file(stream: TcpStream, path: PathBuf, missing_message: &str) {
    if !path.is_file() {
        write_json_response(
            stream,
            "HTTP/1.1 404 Not Found",
            &serde_json::json!({"ok":false,"error":missing_message}).to_string(),
        );
        return;
    }

    match fs::read(&path) {
        Ok(bytes) => write_response(
            stream,
            "HTTP/1.1 200 OK",
            "application/octet-stream",
            &bytes,
        ),
        Err(error) => write_json_response(
            stream,
            "HTTP/1.1 500 Internal Server Error",
            &serde_json::json!({"ok":false,"error":error.to_string()}).to_string(),
        ),
    }
}

fn save_binary_file(stream: TcpStream, request: &[u8], final_path: PathBuf, file_name: &str) {
    let (_, writable) = ensure_workspace();

    if !writable {
        write_json_response(
            stream,
            "HTTP/1.1 500 Internal Server Error",
            r#"{"ok":false,"error":"C:\\TSE\\NAIADD is not writable."}"#,
        );
        return;
    }

    let body = request_body(request);
    if body.is_empty() {
        write_json_response(
            stream,
            "HTTP/1.1 400 Bad Request",
            r#"{"ok":false,"error":"Request body is empty."}"#,
        );
        return;
    }

    let temp_path = workspace_path().join(format!("{file_name}.tmp"));
    let save_result = fs::write(&temp_path, body).and_then(|_| {
        if final_path.exists() {
            fs::remove_file(&final_path)?;
        }
        fs::rename(&temp_path, &final_path)
    });

    match save_result {
        Ok(_) => write_json_response(
            stream,
            "HTTP/1.1 200 OK",
            r#"{"ok":true,"saved":true}"#,
        ),
        Err(error) => {
            let _ = fs::remove_file(&temp_path);
            write_json_response(
                stream,
                "HTTP/1.1 500 Internal Server Error",
                &serde_json::json!({"ok":false,"error":error.to_string()}).to_string(),
            );
        }
    }
}

fn handle_client(mut stream: TcpStream) {
    mark_helper_activity();

    let request = match read_http_request(&mut stream) {
        Ok(request) => request,
        Err(error) => {
            write_json_response(
                stream,
                "HTTP/1.1 413 Payload Too Large",
                &format!(
                    r#"{{"ok":false,"error":{}}}"#,
                    serde_json::to_string(&error).unwrap()
                ),
            );
            return;
        }
    };

    let header_end = request
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap_or(request.len());

    let headers =
        String::from_utf8_lossy(&request[..header_end]);

    let request_line =
        headers.lines().next().unwrap_or_default();

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let url_path = parts.next().unwrap_or_default();

    if (url_path == "/survey-state" || url_path.starts_with("/survey-state?") || url_path == "/submission-archive" || url_path == "/submission-delivery" || url_path.starts_with("/submission-delivery?") || url_path == "/survey-archive-capabilities" || url_path == "/user-profile" || url_path == PRODUCTION_BUNDLE_PATH || url_path == PRODUCTION_META_PATH || url_path == PRODUCTION_KEY_PATH
        || matches!(url_path, "/snapshot" | "/snapshot-meta" | "/snapshot-index" | "/saved-queries" | "/theme-state")
        || url_path == PRODUCTION_APP_INFO_PATH)
        && !credential_request_allowed(&headers) {
        write_json_response(stream, "HTTP/1.1 403 Forbidden", r#"{"ok":false,"error":"Origin not allowed"}"#);
        return;
    }
    if method == "GET" && url_path == "/survey-archive-capabilities" {
        write_json_response(stream, "HTTP/1.1 200 OK", r#"{"ok":true,"archiveVersion":1}"#);
        return;
    }
    if method == "PUT" && url_path == "/submission-delivery" {
        save_delivery_record(stream, &request);
        return;
    }
    if method == "GET" && url_path.starts_with("/submission-delivery?") {
        serve_delivery_records(stream, url_path);
        return;
    }
    if method == "PUT" && url_path == "/submission-archive" {
        save_submission_archive(stream, &request);
        return;
    }
    if method == "GET" && url_path.starts_with("/survey-state?") {
        serve_user_survey_state(stream, url_path);
        return;
    }

    if method == "OPTIONS" {
        if url_path == WORKSTATION_CREDENTIAL_PATH
            && !credential_request_allowed(&headers)
        {
            write_json_response(
                stream,
                "HTTP/1.1 403 Forbidden",
                r#"{"ok":false,"error":"Credential access is not allowed from this origin."}"#,
            );
            return;
        }

        if url_path == SNAPSHOT_KEY_PATH
            && !credential_request_allowed(&headers)
        {
            write_json_response(
                stream,
                "HTTP/1.1 403 Forbidden",
                r#"{"ok":false,"error":"Snapshot-key access is not allowed from this origin."}"#,
            );
            return;
        }

        if url_path == APP_UPDATE_PATH
            && !navigator_origin_allowed_for_app_update(&headers)
        {
            write_json_response(
                stream,
                "HTTP/1.1 403 Forbidden",
                r#"{"ok":false,"error":"App update access is not allowed from this origin."}"#,
            );
            return;
        }

        write_response(
            stream,
            "HTTP/1.1 204 No Content",
            "text/plain",
            b"",
        );
        return;
    }

    if method == "GET" && (url_path == "/session" || url_path == "/session/") {
        serve_session_chooser(stream);
        return;
    }

    if method == "POST" && url_path == HELPER_SHUTDOWN_PATH {
        let host=request_header_value(&headers,"host").unwrap_or_default().to_ascii_lowercase();
        if request_header_value(&headers,"origin").is_some() || !["127.0.0.1:43128","localhost:43128"].contains(&host.as_str()){
            write_json_response(stream,"HTTP/1.1 403 Forbidden",r#"{"ok":false,"error":"Native localhost request required."}"#);
            return;
        }
        if APP_UPDATE_IN_PROGRESS.load(Ordering::SeqCst) || SURVEY_ARCHIVE_LOCK.try_lock().is_err() {
            write_json_response(stream,"HTTP/1.1 409 Conflict",r#"{"ok":false,"error":"The helper is currently saving or updating. Retry after completion."}"#);
            return;
        }
        write_json_response(
            stream,
            "HTTP/1.1 200 OK",
            r#"{"ok":true,"shuttingDown":true}"#,
        );

        thread::spawn(|| {
            thread::sleep(Duration::from_millis(150));
            std::process::exit(0);
        });

        return;
    }

    if method == "GET" && url_path == "/status" {
        match serde_json::to_string(&status()) {
            Ok(body) => {
                write_json_response(
                    stream,
                    "HTTP/1.1 200 OK",
                    &body,
                );
            }
            Err(_) => {
                write_json_response(
                    stream,
                    "HTTP/1.1 500 Internal Server Error",
                    r#"{"ok":false}"#,
                );
            }
        }

        return;
    }

    if method=="GET" && url_path==PRODUCTION_APP_INFO_PATH {
        let result=Client::builder().connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(12)).build()
            .map_err(|e|e.to_string()).and_then(|client|fetch_remote_app_manifest(&client));
        match result {
            Ok(manifest)=>{
                let compatibility=validate_release_manifest(&manifest).and_then(|_|{
                    if read_local_app_manifest().as_ref().map(|local|manifest_is_older(&manifest,local)).unwrap_or(false) {
                        Err("Production manifest is older than the installed candidate.".into())
                    }else{Ok(())}
                });
                write_json_response(stream,"HTTP/1.1 200 OK",&serde_json::json!({
                    "version":manifest.version,"builtAt":manifest.built_at,"compatible":compatibility.is_ok(),"reason":compatibility.err()
                }).to_string());
            }
            Err(error)=>write_json_response(stream,"HTTP/1.1 503 Service Unavailable",&serde_json::json!({"error":error}).to_string()),
        }
        return;
    }

    if method == "POST" && url_path == APP_UPDATE_PATH {
        if !navigator_origin_allowed_for_app_update(&headers) {
            write_json_response(
                stream,
                "HTTP/1.1 403 Forbidden",
                r#"{"ok":false,"error":"App update access is not allowed from this origin."}"#,
            );
            return;
        }

        let started = trigger_app_update();

        let body = serde_json::json!({
            "ok": true,
            "started": started,
            "alreadyRunning": !started,
        });

        write_json_response(
            stream,
            "HTTP/1.1 202 Accepted",
            &body.to_string(),
        );
        return;
    }

    if url_path == WORKSTATION_CREDENTIAL_PATH {
        if !credential_request_allowed(&headers) {
            write_json_response(
                stream,
                "HTTP/1.1 403 Forbidden",
                r#"{"ok":false,"error":"Credential access is not allowed from this origin."}"#,
            );
            return;
        }

        if method == "GET" {
            match read_windows_workstation_credential() {
                Ok(Some((email, password))) => {
                    let body = serde_json::json!({
                        "ok": true,
                        "email": email,
                        "password": password,
                    });

                    write_json_response(
                        stream,
                        "HTTP/1.1 200 OK",
                        &body.to_string(),
                    );
                }
                Ok(None) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 404 Not Found",
                        r#"{"ok":false,"error":"No saved workstation credential is available."}"#,
                    );
                }
                Err(error) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 500 Internal Server Error",
                        &serde_json::json!({
                            "ok": false,
                            "error": error,
                        })
                        .to_string(),
                    );
                }
            }

            return;
        }

        if method == "PUT" {
            let body = request_body(&request);

            let payload = match serde_json::from_slice::<
                WorkstationCredentialRequest,
            >(body)
            {
                Ok(payload) => payload,
                Err(_) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 400 Bad Request",
                        r#"{"ok":false,"error":"Credential payload is invalid."}"#,
                    );
                    return;
                }
            };

            match save_windows_workstation_credential(
                payload.email.trim(),
                &payload.password,
            ) {
                Ok(()) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 200 OK",
                        r#"{"ok":true,"saved":true}"#,
                    );
                }
                Err(error) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 500 Internal Server Error",
                        &serde_json::json!({
                            "ok": false,
                            "error": error,
                        })
                        .to_string(),
                    );
                }
            }

            return;
        }

        if method == "DELETE" {
            match delete_windows_workstation_credential() {
                Ok(()) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 200 OK",
                        r#"{"ok":true,"deleted":true}"#,
                    );
                }
                Err(error) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 500 Internal Server Error",
                        &serde_json::json!({
                            "ok": false,
                            "error": error,
                        })
                        .to_string(),
                    );
                }
            }

            return;
        }
    }

    if url_path == SNAPSHOT_KEY_PATH {
        if !credential_request_allowed(&headers) {
            write_json_response(
                stream,
                "HTTP/1.1 403 Forbidden",
                r#"{"ok":false,"error":"Snapshot-key access is not allowed from this origin."}"#,
            );
            return;
        }

        if method == "GET" {
            match read_windows_snapshot_key() {
                Ok(Some(snapshot_key)) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 200 OK",
                        &serde_json::json!({
                            "ok": true,
                            "snapshotKey": snapshot_key,
                        }).to_string(),
                    );
                }
                Ok(None) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 404 Not Found",
                        r#"{"ok":false,"error":"No saved snapshot key is available."}"#,
                    );
                }
                Err(error) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 500 Internal Server Error",
                        &serde_json::json!({
                            "ok": false,
                            "error": error,
                        }).to_string(),
                    );
                }
            }
            return;
        }

        if method == "PUT" {
            let payload = match serde_json::from_slice::<SnapshotKeyRequest>(
                request_body(&request),
            ) {
                Ok(payload) => payload,
                Err(_) => {
                    write_json_response(
                        stream,
                        "HTTP/1.1 400 Bad Request",
                        r#"{"ok":false,"error":"Snapshot-key payload is invalid."}"#,
                    );
                    return;
                }
            };

            match save_windows_snapshot_key(&payload.snapshot_key) {
                Ok(()) => write_json_response(
                    stream,
                    "HTTP/1.1 200 OK",
                    r#"{"ok":true,"saved":true}"#,
                ),
                Err(error) => write_json_response(
                    stream,
                    "HTTP/1.1 500 Internal Server Error",
                    &serde_json::json!({
                        "ok": false,
                        "error": error,
                    }).to_string(),
                ),
            }
            return;
        }
    }

    if method == "GET" && url_path == "/user-profile" {
        serve_json_file(
            stream,
            user_profile_path(),
            "No offline user profile has been saved yet.",
        );
        return;
    }

    if method == "PUT" && url_path == "/user-profile" {
        save_json_file(
            stream,
            &request,
            user_profile_path(),
            USER_PROFILE_FILENAME,
        );
        return;
    }

    if method == "GET" && url_path == "/survey-state" {
        let state = saved_workstation_uid().and_then(|uid| stored_survey_state(&uid));
        match state {
            Some(state) => write_json_response(stream, "HTTP/1.1 200 OK", &state.to_string()),
            None => write_json_response(stream, "HTTP/1.1 404 Not Found", r#"{"ok":false,"error":"No offline survey state for this user"}"#),
        }
        return;
    }

    if method == "PUT" && url_path == "/survey-state" {
        save_survey_state(stream, &request);
        return;
    }

    if method == "GET" && url_path == "/saved-queries" {
        serve_json_file(
            stream,
            saved_queries_path(),
            "No offline saved queries have been saved yet.",
        );
        return;
    }

    if method == "PUT" && url_path == "/saved-queries" {
        save_json_file(
            stream,
            &request,
            saved_queries_path(),
            SAVED_QUERIES_FILENAME,
        );
        return;
    }

    if method == "GET" && url_path == "/theme-state" {
        serve_json_file(
            stream,
            theme_state_path(),
            "No offline theme state has been saved yet.",
        );
        return;
    }

    if method == "PUT" && url_path == "/theme-state" {
        save_json_file(
            stream,
            &request,
            theme_state_path(),
            THEME_STATE_FILENAME,
        );
        return;
    }

    if method == "PUT" && url_path == PRODUCTION_BUNDLE_PATH {
        save_production_bundle(stream, &request);
        return;
    }
    if method == "GET" && url_path == PRODUCTION_BUNDLE_PATH {
        serve_binary_file(stream, production_bundle_path(), "No synchronized production bundle is available.");
        return;
    }
    if method == "GET" && (url_path == PRODUCTION_META_PATH || url_path == PRODUCTION_KEY_PATH
        || matches!(url_path, "/snapshot" | "/snapshot-meta" | "/snapshot-index" | "/saved-queries" | "/theme-state")
        || url_path == PRODUCTION_APP_INFO_PATH) {
        serve_production_info(stream, url_path == PRODUCTION_KEY_PATH);
        return;
    }

    if method == "GET" && url_path == "/snapshot" {
        serve_binary_file(stream, snapshot_path(), "No offline snapshot has been saved yet.");
        return;
    }

    if method == "PUT" && url_path == "/snapshot" {
        save_binary_file(stream, &request, snapshot_path(), SNAPSHOT_FILENAME);
        return;
    }

    if method == "GET" && url_path == "/snapshot-meta" {
        serve_json_file(stream, snapshot_meta_path(), "No offline snapshot metadata has been saved yet.");
        return;
    }

    if method == "PUT" && url_path == "/snapshot-meta" {
        save_json_file(stream, &request, snapshot_meta_path(), SNAPSHOT_META_FILENAME);
        return;
    }

    if method == "GET" && url_path == "/snapshot-index" {
        serve_binary_file(stream, snapshot_index_path(), "No offline snapshot index has been saved yet.");
        return;
    }

    if method == "PUT" && url_path == "/snapshot-index" {
        save_binary_file(stream, &request, snapshot_index_path(), SNAPSHOT_INDEX_FILENAME);
        return;
    }

    if method == "GET" {
        serve_app(stream, url_path);
        return;
    }

    write_json_response(
        stream,
        "HTTP/1.1 404 Not Found",
        r#"{"error":"Not found"}"#,
    );
}

fn start_idle_shutdown_monitor() {
    mark_helper_activity();

    thread::spawn(|| loop {
        thread::sleep(HELPER_IDLE_CHECK_INTERVAL);

        if APP_UPDATE_IN_PROGRESS.load(Ordering::SeqCst) {
            mark_helper_activity();
            continue;
        }

        if helper_idle_for() >= HELPER_IDLE_TIMEOUT {
            println!(
                "NAIADD Offline Helper has been idle for {} minutes and will exit.",
                HELPER_IDLE_TIMEOUT.as_secs() / 60
            );
            std::process::exit(0);
        }
    });
}

fn start_local_api() {
    thread::spawn(|| {
        let listener =
            match TcpListener::bind(API_ADDRESS) {
                Ok(listener) => listener,
                Err(error) => {
                    eprintln!(
                        "Unable to start NAIADD helper API on {API_ADDRESS}: {error}"
                    );
                    return;
                }
            };

        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    thread::spawn(|| {
                        handle_client(stream)
                    });
                }
                Err(error) => {
                    eprintln!(
                        "NAIADD helper connection failed: {error}"
                    );
                }
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Some(running)=probe_running_helper(){
        if running.version==HELPER_VERSION{return;}
        if !request_running_helper_shutdown(){eprintln!("Previous Offline Helper is busy. Close it safely before starting the upgrade.");return;}
        for _ in 0..50 {
            if !helper_is_running(){break;}
            thread::sleep(Duration::from_millis(100));
        }
        if helper_is_running(){eprintln!("Previous Offline Helper is still running. Upgrade deferred.");return;}
    }
    let _ = ensure_workspace();

    tauri::Builder::default()
        .setup(|app| {
            match app.path().resource_dir() {
                Ok(resource_dir) => {
                    if let Err(error) =
                        install_bundled_offline_app(
                            &resource_dir,
                        )
                    {
                        eprintln!(
                            "Unable to install bundled NAIADD offline app: {error}"
                        );
                    }
                }
                Err(error) => {
                    eprintln!(
                        "Unable to locate NAIADD helper resource directory: {error}"
                    );
                }
            }

            start_local_api();
            start_idle_shutdown_monitor();

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect(
            "error while running NAIADD Offline Helper",
        );
}

#[cfg(test)]
mod release_manifest_tests {
    use super::*;

    fn manifest(version: &str, built_at: &str) -> OfflineAppManifest {
        OfflineAppManifest {
            format: "NAIADD_OFFLINE_APP_MANIFEST_V1".into(),
            version: version.into(),
            built_at: built_at.into(),
            compatibility_epoch: APP_COMPATIBILITY_EPOCH,
            minimum_helper_version: HELPER_VERSION.into(),
            files: ["index.html","data/data_entry_lists.json","data/species_list.json",
                "data/distributions/observations/manifest.json","data/distributions/lookups/species-reference.json",
                "spatial/counties.geojson","spatial/states.geojson","spatial/huc06.geojson","spatial/huc08.geojson",
                "spatial/physiographic_provinces.geojson","spatial/distributions/huc10.geojson",
                "spatial/distributions/huc12.geojson","spatial/distributions/te-waters.geojson"]
                .iter().map(|path| OfflineAppFile { path: (*path).into(), size: 0, sha256: "0".repeat(64) }).collect(),
        }
    }

    #[test]
    fn reject_unsafe_windows_paths() {
        for path in ["../drafts/a.json","/absolute","C:/outside","a/%2e%2e/x","a//b","a/./b","NUL.json","folder/abc."] {
            assert!(safe_manifest_relative_path(path).is_none(), "{path}");
        }
        assert!(safe_manifest_relative_path("data/distributions/observations/manifest.json").is_some());
    }

    #[test]
    fn gate_legacy_or_newer_helper_required_and_missing_resources() {
        let mut release=manifest("new","2027-01-01T00:00:00.000Z");
        assert!(validate_release_manifest(&release).is_ok());
        release.compatibility_epoch=0;
        assert!(validate_release_manifest(&release).is_err());
        release.compatibility_epoch=APP_COMPATIBILITY_EPOCH;
        release.minimum_helper_version="99.0.0".into();
        assert!(validate_release_manifest(&release).is_err());
        release.minimum_helper_version=HELPER_VERSION.into();
        release.files.pop();
        assert!(validate_release_manifest(&release).is_err());
    }

    #[test]
    fn older_production_or_bundled_version_cannot_downgrade_candidate() {
        let old=manifest("old","2026-12-01T00:00:00.000Z");
        let new=manifest("new","2027-01-01T00:00:00.000Z");
        assert!(manifest_is_older(&old,&new));
        assert!(!manifest_is_older(&new,&old));
    }
}

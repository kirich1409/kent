use serde::{Deserialize, Serialize};
use std::collections::{hash_map::Entry, HashMap};
use std::path::Path;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{http, Manager, Runtime, UriSchemeContext, UriSchemeResponder, WebviewWindow, Window};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use tauri::{DragDropEvent, Emitter, EventTarget, WindowEvent};
use tokio_util::sync::CancellationToken;

pub const SCHEME: &str = "kent-screenshot";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const DROPPED_FILES: &str = "app://dropped-files";

type ScreenshotOperations = HashMap<(String, String), Arc<CancellationToken>>;

#[derive(Default)]
pub struct ScreenshotState {
    pending: Mutex<ScreenshotOperations>,
}

struct WindowOperation<'a> {
    state: &'a ScreenshotState,
    key: (String, String),
    token: Arc<CancellationToken>,
}

impl Drop for WindowOperation<'_> {
    fn drop(&mut self) {
        let mut pending = self
            .state
            .pending
            .lock()
            .expect("screenshot operation lock");
        if let Entry::Occupied(entry) = pending.entry(self.key.clone()) {
            if Arc::ptr_eq(entry.get(), &self.token) {
                entry.remove();
            }
        }
    }
}

impl ScreenshotState {
    pub(crate) fn draft_scope(&self, _window_label: &str) -> Option<DraftScope> {
        None
    }

    pub(crate) fn offer_draft_file(
        &self,
        _window_label: &str,
        _scope: Option<&DraftScope>,
        _path: &Path,
    ) -> Option<DraftOffer> {
        None
    }

    pub(crate) fn original_response(
        &self,
        _webview_label: &str,
        _request: http::Request<Vec<u8>>,
    ) -> http::Response<Vec<u8>> {
        let mut response = http::Response::new(Vec::new());
        *response.status_mut() = http::StatusCode::SERVICE_UNAVAILABLE;
        response.headers_mut().insert(
            http::header::CACHE_CONTROL,
            http::HeaderValue::from_static("no-store"),
        );
        response
    }

    fn start(&self, label: &str, operation_id: String) -> Result<WindowOperation<'_>, Failure> {
        let key = (label.to_owned(), operation_id);
        let mut pending = self.pending.lock().expect("screenshot operation lock");
        let Entry::Vacant(entry) = pending.entry(key.clone()) else {
            return Err(Failure::OperationUnavailable);
        };
        let token = Arc::new(CancellationToken::new());
        entry.insert(token.clone());
        Ok(WindowOperation {
            state: self,
            key,
            token,
        })
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Failure {
    OperationUnavailable,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SaveDestinationSelection {
    Selected { path: String },
    Canceled,
    Failed { failure: Failure },
}

impl From<Result<Option<String>, Failure>> for SaveDestinationSelection {
    fn from(selection: Result<Option<String>, Failure>) -> Self {
        match selection {
            Ok(Some(path)) => Self::Selected { path },
            Ok(None) => Self::Canceled,
            Err(failure) => Self::Failed { failure },
        }
    }
}

pub type DraftScope = String;
pub type DraftOffer = String;
pub type DraftGrant = String;

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum Source {
    Server(ServerFile),
    Draft(DraftFile),
}

#[derive(Deserialize, Serialize)]
pub struct ServerFile {
    kind: ServerSourceKind,
    url: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ServerSourceKind {
    Server,
}

#[derive(Deserialize, Serialize)]
pub struct IdentityWordPair {
    high: u32,
    low: u32,
}

#[derive(Deserialize, Serialize)]
pub struct FileIdentity {
    device: IdentityWordPair,
    inode: IdentityWordPair,
}

#[derive(Deserialize, Serialize)]
pub struct LocalFile {
    path: String,
    identity: FileIdentity,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum LocalSource {
    Verified(LocalFile),
    Draft(DraftFile),
}

#[derive(Deserialize, Serialize)]
pub struct DraftFile {
    kind: DraftSourceKind,
    scope: DraftScope,
    grant: DraftGrant,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum DraftSourceKind {
    Draft,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalAction {
    Check,
    Open,
    Reveal,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofRequest {
    socket_path: String,
    root_id: String,
    handshake_frame: Vec<u8>,
    verify_frame: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofFrames {
    pub handshake_frame: Vec<u8>,
    pub verify_frame: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thumbnail {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

fn unavailable<T>() -> Result<T, Failure> {
    Err(Failure::OperationUnavailable)
}

fn window_operation_unavailable<T, R: Runtime>(
    window: &WebviewWindow<R>,
    operation_id: String,
) -> Result<T, Failure> {
    let state = window.state::<ScreenshotState>();
    let _operation = state.start(window.label(), operation_id)?;
    unavailable()
}

#[tauri::command]
pub async fn read_screenshot_thumbnail<R: Runtime>(
    window: WebviewWindow<R>,
    operation_id: String,
    source: Source,
) -> Result<Thumbnail, Failure> {
    let _ = source;
    window_operation_unavailable(&window, operation_id)
}

#[tauri::command]
pub async fn open_screenshot_original<R: Runtime>(
    window: WebviewWindow<R>,
    operation_id: String,
    source: Source,
) -> Result<String, Failure> {
    let _ = source;
    window_operation_unavailable(&window, operation_id)
}

#[tauri::command]
pub async fn release_screenshot_original<R: Runtime>(
    window: WebviewWindow<R>,
    handle: String,
) -> Result<(), Failure> {
    let _ = (window, handle);
    unavailable()
}

#[tauri::command]
pub async fn select_screenshot_save_destination<R: Runtime>(
    window: WebviewWindow<R>,
    title: String,
    suggested_filename: String,
) -> SaveDestinationSelection {
    let _ = (window, title, suggested_filename);
    unavailable().into()
}

#[tauri::command]
pub async fn save_screenshot_copy<R: Runtime>(
    window: WebviewWindow<R>,
    operation_id: String,
    source: Source,
    destination: String,
) -> Result<(), Failure> {
    let _ = (source, destination);
    window_operation_unavailable(&window, operation_id)
}

#[tauri::command]
pub async fn exchange_screenshot_local_proof<R: Runtime>(
    window: WebviewWindow<R>,
    operation_id: String,
    request: ProofRequest,
) -> Result<Option<ProofFrames>, Failure> {
    let _ = request;
    window_operation_unavailable(&window, operation_id)
}

#[tauri::command]
pub async fn inspect_or_act_on_local_screenshot<R: Runtime>(
    window: WebviewWindow<R>,
    operation_id: String,
    source: LocalSource,
    action: LocalAction,
) -> Result<bool, Failure> {
    let _ = (source, action);
    window_operation_unavailable(&window, operation_id)
}

#[tauri::command]
pub async fn cancel_screenshot_operation<R: Runtime>(
    window: WebviewWindow<R>,
    operation_id: String,
) {
    let state = window.state::<ScreenshotState>();
    let pending = state.pending.lock().expect("screenshot operation lock");
    if let Some(token) = pending.get(&(window.label().to_owned(), operation_id)) {
        token.cancel();
    }
}

pub fn close_window<R: Runtime>(window: &Window<R>) {
    let state = window.state::<ScreenshotState>();
    let mut pending = state.pending.lock().expect("screenshot operation lock");
    pending.retain(|(label, _), token| {
        if label == window.label() {
            token.cancel();
            return false;
        }
        true
    });
}

pub fn serve_original<R: Runtime>(
    context: UriSchemeContext<'_, R>,
    request: http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let state = context.app_handle().state::<ScreenshotState>();
    responder.respond(state.original_response(context.webview_label(), request));
}

#[tauri::command]
pub async fn begin_screenshot_draft<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<DraftScope, Failure> {
    let _ = window;
    unavailable()
}

#[tauri::command]
pub async fn end_screenshot_draft<R: Runtime>(
    window: WebviewWindow<R>,
    scope: DraftScope,
) -> Result<(), Failure> {
    let _ = (window, scope);
    unavailable()
}

#[tauri::command]
pub async fn claim_screenshot_draft_offers<R: Runtime>(
    window: WebviewWindow<R>,
    scope: DraftScope,
    offers: Vec<DraftOffer>,
) -> Result<Vec<DraftGrant>, Failure> {
    let _ = (window, scope, offers);
    unavailable()
}

#[tauri::command]
pub async fn discard_screenshot_draft_offers<R: Runtime>(
    window: WebviewWindow<R>,
    offers: Vec<DraftOffer>,
) -> Result<(), Failure> {
    let _ = (window, offers);
    unavailable()
}

#[tauri::command]
pub async fn release_screenshot_draft_grants<R: Runtime>(
    window: WebviewWindow<R>,
    scope: DraftScope,
    grants: Vec<DraftGrant>,
) -> Result<(), Failure> {
    let _ = (window, scope, grants);
    unavailable()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[derive(Clone, Serialize)]
struct DroppedFile {
    path: PathBuf,
    offer: Option<DraftOffer>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn dispatch_file_drop<R: Runtime>(
    window: &Window<R>,
    event: &WindowEvent,
) -> tauri::Result<()> {
    if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
        let state = window.state::<ScreenshotState>();
        let label = window.label();
        let scope = state.draft_scope(label);
        let payload = paths
            .iter()
            .cloned()
            .map(|path| {
                let offer = state.offer_draft_file(label, scope.as_ref(), &path);
                DroppedFile { path, offer }
            })
            .collect::<Vec<_>>();
        window.emit_to(EventTarget::webview_window(label), DROPPED_FILES, payload)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "screenshots_tests.rs"]
mod tests;

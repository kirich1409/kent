use super::*;
use crate::clipboard::{paste_image, ClipboardPaste};
use flate2::read::GzDecoder;
use image::{
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, FilterType, PngEncoder},
        webp::WebPEncoder,
    },
    ExtendedColorType, ImageEncoder,
};
use std::{
    borrow::Cow,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    thread::{self, JoinHandle},
    time::Duration,
};
use tauri::{
    test::{mock_builder, mock_context, noop_assets, MockRuntime},
    App, WebviewWindowBuilder,
};

fn app() -> App<MockRuntime> {
    mock_builder()
        .manage(ScreenshotState::default())
        .build(mock_context(noop_assets()))
        .unwrap()
}

fn window(app: &App<MockRuntime>, label: &str) -> WebviewWindow<MockRuntime> {
    WebviewWindowBuilder::new(app, label, Default::default())
        .build()
        .unwrap()
}

fn fixture_png(red: u8) -> Vec<u8> {
    encode_png(2, 1, &[red, 21, 33, red, 81, 33], ExtendedColorType::Rgb8)
}

fn encode_png(width: u32, height: u32, pixels: &[u8], color: ExtendedColorType) -> Vec<u8> {
    let mut image = Vec::new();
    PngEncoder::new_with_quality(&mut image, CompressionType::Fast, FilterType::NoFilter)
        .write_image(pixels, width, height, color)
        .unwrap();
    image
}

fn noise_png(width: u32, height: u32) -> Vec<u8> {
    let mut pixels = vec![0; (width * height * 3) as usize];
    let mut seed = 8027_u64;
    let (chunks, tail) = pixels.as_chunks_mut::<8>();
    assert!(tail.is_empty());
    for chunk in chunks {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        *chunk = seed.to_le_bytes();
    }
    encode_png(width, height, &pixels, ExtendedColorType::Rgb8)
}

struct TestBodyServer {
    listener: TcpListener,
}

impl TestBodyServer {
    fn new() -> Self {
        Self {
            listener: TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap(),
        }
    }

    fn source(&self) -> Source {
        Source::Server(ServerFile {
            kind: ServerSourceKind::Server,
            url: format!(
                "http://{}/session-screenshot?capability=test-source",
                self.listener.local_addr().unwrap()
            ),
        })
    }

    fn reply(self, body: Vec<u8>, declared_length: usize) -> BodyPeer {
        self.reply_then(body, declared_length, drop)
    }

    fn reply_then(
        self,
        body: Vec<u8>,
        declared_length: usize,
        sent: impl FnOnce(TcpStream) + Send + 'static,
    ) -> BodyPeer {
        self.listener.set_nonblocking(true).unwrap();
        let cancel = CancellationToken::new();
        let cancel_accept = cancel.clone();
        let thread = thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(8);
            let mut socket = loop {
                if cancel_accept.is_cancelled() {
                    return;
                }
                match self.listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(err)
                        if err.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(err) => panic!("read screenshot HTTP request: {err}"),
                }
            };
            let timeout = Some(Duration::from_secs(3));
            socket.set_read_timeout(timeout).unwrap();
            socket.set_write_timeout(timeout).unwrap();
            let mut reader = BufReader::new(&mut socket);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(
                line.split_ascii_whitespace().take(2).collect::<Vec<_>>(),
                ["GET", "/session-screenshot?capability=test-source"]
            );
            loop {
                line.clear();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {declared_length}\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            socket.write_all(&body).unwrap();
            sent(socket);
        });
        BodyPeer {
            cancel,
            thread: Some(thread),
        }
    }
}

struct BodyPeer {
    cancel: CancellationToken,
    thread: Option<JoinHandle<()>>,
}

impl BodyPeer {
    fn finish(mut self) {
        self.thread.take().unwrap().join().unwrap();
    }
}

impl Drop for BodyPeer {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn get_original(
    app: &App<MockRuntime>,
    webview: &WebviewWindow<MockRuntime>,
    handle: &str,
) -> http::Response<Vec<u8>> {
    let request = http::Request::get(format!("{SCHEME}://localhost/{handle}"))
        .body(Vec::new())
        .unwrap();
    app.state::<ScreenshotState>()
        .original_response(webview.label(), request)
}

fn assert_original(response: http::Response<Vec<u8>>, expected: &[u8]) {
    assert_eq!(response.status(), http::StatusCode::OK);
    let headers = response.headers();
    assert_eq!(
        headers[http::header::CONTENT_TYPE],
        image::guess_format(expected).unwrap().to_mime_type()
    );
    assert_eq!(headers[http::header::CACHE_CONTROL], "no-store");
    assert_eq!(
        headers[http::header::CONTENT_LENGTH]
            .to_str()
            .unwrap()
            .parse::<usize>()
            .unwrap(),
        expected.len()
    );
    assert!(
        response.body() == expected,
        "WebView original bytes changed"
    );
}

fn assert_not_served(response: http::Response<Vec<u8>>, original: &[u8]) {
    assert!(response.status().is_client_error(), "{}", response.status());
    assert_ne!(response.body(), original);
}

fn require_success<T>(result: Result<T, Failure>) -> T {
    match result {
        Ok(value) => value,
        Err(failure) => panic!(
            "native screenshot command: {}",
            serde_json::to_value(failure).unwrap()
        ),
    }
}

async fn load_original(window: &WebviewWindow<MockRuntime>, id: &str, body: &[u8]) -> String {
    let peer = TestBodyServer::new();
    let source = peer.source();
    let response = peer.reply(body.to_vec(), body.len());
    let handle =
        require_success(open_screenshot_original(window.clone(), id.to_owned(), source).await);
    response.finish();
    handle
}

#[test]
fn original_is_served_to_its_owner_until_switch_or_release() {
    tauri::async_runtime::block_on(async {
        let app = app();
        let main = window(&app, "main");
        let chat = window(&app, "chat-secondary");
        let first = fixture_png(7);
        let second = fixture_png(123);

        let handle = load_original(&chat, "first", &first).await;
        assert_original(get_original(&app, &chat, &handle), &first);
        assert_not_served(get_original(&app, &main, &handle), &first);

        let replacement = load_original(&chat, "second", &second).await;
        assert_original(get_original(&app, &chat, &replacement), &second);
        assert_not_served(get_original(&app, &chat, &handle), &first);

        require_success(release_screenshot_original(chat.clone(), replacement.clone()).await);
        assert_not_served(get_original(&app, &chat, &replacement), &second);
    });
}

async fn assert_saved_copy(chat: WebviewWindow<MockRuntime>, expected: &[u8]) {
    let save_dir = tempfile::tempdir().unwrap();
    let destination = save_dir.path().join("saved screenshot.png");
    let peer = TestBodyServer::new();
    let source = peer.source();
    let response = peer.reply(expected.to_vec(), expected.len());

    require_success(
        save_screenshot_copy(
            chat,
            "save".to_owned(),
            source,
            destination.to_str().unwrap().to_owned(),
        )
        .await,
    );
    response.finish();
    let saved = std::fs::read(destination).unwrap();
    assert_eq!(saved.len(), expected.len());
    assert!(saved == expected, "saved original bytes changed");
}

#[test]
fn save_copy_writes_the_received_bytes() {
    let app = app();
    tauri::async_runtime::block_on(assert_saved_copy(window(&app, "main"), &fixture_png(28)));
}

fn png_dimensions(bytes: &[u8]) -> (u32, u32) {
    image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png)
        .into_dimensions()
        .unwrap()
}

#[test]
fn six_k_original_reaches_webview_and_saved_copy_byte_for_byte() {
    let archive: &[u8] =
        include_bytes!("../../../../server/transport/testdata/screenshots/report-6k.png.gz");
    let mut original = Vec::new();
    GzDecoder::new(archive).read_to_end(&mut original).unwrap();
    assert!(original.len() > 20 * 1024 * 1024);
    assert_eq!(png_dimensions(&original), (6144, 3456));
    let app = app();
    let chat = window(&app, "main");
    tauri::async_runtime::block_on(async {
        let handle = load_original(&chat, "six-k", &original).await;
        assert_original(get_original(&app, &chat, &handle), &original);
        require_success(release_screenshot_original(chat.clone(), handle.clone()).await);
        assert_not_served(get_original(&app, &chat, &handle), &original);
        assert_saved_copy(chat, &original).await;
    });
}

fn assert_preserved_destination(transfer: impl FnOnce(&Path)) {
    let folder = tempfile::tempdir().unwrap();
    let destination = folder.path().join("previous.png");
    let previous = fixture_png(12);
    std::fs::write(&destination, &previous).unwrap();
    transfer(&destination);
    assert_eq!(std::fs::read(destination).unwrap(), previous);
    assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
}

#[test]
fn incomplete_download_preserves_the_existing_file_and_cleans_up() {
    let app = app();
    let chat = window(&app, "main");
    assert_preserved_destination(|destination| {
        let complete = fixture_png(98);
        let peer = TestBodyServer::new();
        let source = peer.source();
        let response = peer.reply(complete[..complete.len() / 2].to_vec(), complete.len());
        let result = tauri::async_runtime::block_on(save_screenshot_copy(
            chat,
            "interrupted-save".to_owned(),
            source,
            destination.to_str().unwrap().to_owned(),
        ));
        let failure = match result {
            Ok(()) => panic!("a partial HTTP response was accepted as a saved copy"),
            Err(failure) => failure,
        };
        assert_eq!(
            serde_json::to_value(failure).unwrap(),
            serde_json::json!({ "kind": "transport_failure" })
        );
        response.finish();
    });
}

async fn cancel_during_transfer(
    chat: &WebviewWindow<MockRuntime>,
    id: &str,
    destination: Option<&Path>,
) {
    let peer = TestBodyServer::new();
    let source = peer.source();
    let mut body = noise_png(512, 512);
    let length = body.len();
    body.truncate(length / 2);
    let (sent, partial) = tokio::sync::oneshot::channel();
    let response = peer.reply_then(body, length, move |socket| sent.send(socket).unwrap());
    let transfer = async {
        match destination {
            Some(path) => {
                save_screenshot_copy(
                    chat.clone(),
                    id.to_owned(),
                    source,
                    path.to_str().unwrap().to_owned(),
                )
                .await
            }
            None => open_screenshot_original(chat.clone(), id.to_owned(), source)
                .await
                .map(drop),
        }
    };
    let mut transfer = std::pin::pin!(transfer);
    let wait_for_partial = async {
        let socket = partial.await.unwrap();
        if let Some(path) = destination {
            while !std::fs::read_dir(path.parent().unwrap())
                .unwrap()
                .any(|entry| {
                    let entry = entry.unwrap();
                    entry.path() != path && entry.metadata().unwrap().len() > 0
                })
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        socket
    };
    let mut socket = tokio::select! {
        result = &mut transfer => {
            require_success(result);
            panic!("accepted a partial response");
        }
        socket = tokio::time::timeout(Duration::from_secs(8), wait_for_partial) =>
            socket.expect("partial download reached the destination"),
    };
    cancel_screenshot_operation(chat.clone(), id.to_owned()).await;
    let result = tokio::time::timeout(Duration::from_secs(3), transfer)
        .await
        .expect("cancelled while the HTTP peer still withheld the tail");
    assert!(result.is_err());
    match socket.read(&mut [0]) {
        Ok(bytes) => assert_eq!(bytes, 0),
        Err(err) => assert_eq!(err.kind(), std::io::ErrorKind::ConnectionReset),
    }
    response.finish();
}

#[test]
fn cancelling_save_discards_partial_file_and_preserves_destination() {
    let app = app();
    let chat = window(&app, "main");
    assert_preserved_destination(|destination| {
        tauri::async_runtime::block_on(cancel_during_transfer(
            &chat,
            "cancel-save",
            Some(destination),
        ));
    });
}

#[test]
fn cancelling_original_revokes_the_previous_handle_before_a_fresh_open() {
    let app = app();
    let chat = window(&app, "main");
    tauri::async_runtime::block_on(async {
        let previous = fixture_png(17);
        let old_handle = load_original(&chat, "previous", &previous).await;
        assert_original(get_original(&app, &chat, &old_handle), &previous);
        cancel_during_transfer(&chat, "open", None).await;
        assert_not_served(get_original(&app, &chat, &old_handle), &previous);
        let body = fixture_png(63);
        let handle = load_original(&chat, "open", &body).await;
        assert_original(get_original(&app, &chat, &handle), &body);
        require_success(release_screenshot_original(chat.clone(), handle.clone()).await);
        assert_not_served(get_original(&app, &chat, &handle), &body);
    });
}

fn draft_source(scope: &DraftScope, grant: &str) -> Source {
    Source::Draft(DraftFile {
        kind: DraftSourceKind::Draft,
        scope: scope.clone(),
        grant: grant.to_owned(),
    })
}

async fn select_draft_image(
    chat: &WebviewWindow<MockRuntime>,
    scope: &DraftScope,
    path: &Path,
    bytes: &[u8],
) -> impl Fn() -> Source {
    std::fs::write(path, bytes).unwrap();
    let offer = chat
        .state::<ScreenshotState>()
        .offer_draft_file(chat.label(), Some(scope), path)
        .expect("native selection in the active editor");
    let grants = require_success(
        claim_screenshot_draft_offers(chat.clone(), scope.clone(), vec![offer]).await,
    );
    let [grant]: [DraftGrant; 1] = grants.try_into().expect("one selected image");
    let scope = scope.clone();
    move || draft_source(&scope, &grant)
}

#[test]
fn selected_png_jpeg_and_webp_decode_to_bounded_thumbnails_and_serve_original_bytes() {
    let pixels = [12, 144, 77, 42, 199, 101];
    let mut jpeg = Vec::new();
    JpegEncoder::new(&mut jpeg)
        .write_image(&pixels, 2, 1, ExtendedColorType::Rgb8)
        .unwrap();
    let mut webp = Vec::new();
    WebPEncoder::new_lossless(&mut webp)
        .write_image(&pixels, 2, 1, ExtendedColorType::Rgb8)
        .unwrap();
    let app = app();
    let chat = window(&app, "main");
    let files = tempfile::tempdir().unwrap();
    tauri::async_runtime::block_on(async {
        let scope = require_success(begin_screenshot_draft(chat.clone()).await);
        for (name, bytes, original_width) in [
            ("capture.jpg", jpeg, 2),
            ("capture.webp", webp, 2),
            ("capture.png", noise_png(2048, 1024), 2048),
        ] {
            let source = select_draft_image(&chat, &scope, &files.path().join(name), &bytes).await;
            let thumbnail = require_success(
                read_screenshot_thumbnail(chat.clone(), "thumb".to_owned(), source()).await,
            );
            assert!(thumbnail.bytes.len() <= 256 * 1024);
            assert_eq!(
                thumbnail.mime_type,
                image::guess_format(&thumbnail.bytes)
                    .unwrap()
                    .to_mime_type()
            );
            let decoded = image::load_from_memory(&thumbnail.bytes).unwrap();
            assert!(decoded.width() <= original_width.min(960));
            assert!(decoded.width().abs_diff(decoded.height() * 2) <= 1);
            let handle = require_success(
                open_screenshot_original(chat.clone(), "open".to_owned(), source()).await,
            );
            assert_original(get_original(&app, &chat, &handle), &bytes);
            require_success(release_screenshot_original(chat.clone(), handle).await);
        }
        require_success(end_screenshot_draft(chat, scope).await);
    });
}

fn assert_image_rejected<T>(result: Result<T, Failure>, name: &str) {
    let Err(failure) = result else {
        panic!("accepted {name}");
    };
    let failure = serde_json::to_value(failure).unwrap();
    assert_ne!(
        failure,
        serde_json::json!({ "kind": "operation_unavailable" }),
        "{name}"
    );
    assert_ne!(
        failure,
        serde_json::json!({ "kind": "draft_grant_unavailable" }),
        "{name}"
    );
}

#[test]
fn selected_image_decode_rejects_bad_data_and_each_raster_limit() {
    let solid = |width, height| {
        encode_png(
            width,
            height,
            &vec![38; (width * height) as usize],
            ExtendedColorType::L8,
        )
    };
    let mut truncated = noise_png(64, 64);
    truncated.truncate(truncated.len() / 2);
    assert_eq!(png_dimensions(&truncated), (64, 64));
    assert!(image::load_from_memory(&truncated).is_err());
    let images = [
        ("bad.png", b"invalid image".to_vec()),
        ("truncated.png", truncated),
        ("wide.png", solid(16_385, 1)),
        ("many-pixels.png", solid(8192, 4097)),
    ];
    let app = app();
    let chat = window(&app, "main");
    let files = tempfile::tempdir().unwrap();
    tauri::async_runtime::block_on(async {
        let scope = require_success(begin_screenshot_draft(chat.clone()).await);
        let control = select_draft_image(
            &chat,
            &scope,
            &files.path().join("control.png"),
            &fixture_png(42),
        )
        .await;
        require_success(
            read_screenshot_thumbnail(chat.clone(), "control".to_owned(), control()).await,
        );
        for (name, bytes) in images {
            let source = select_draft_image(&chat, &scope, &files.path().join(name), &bytes).await;
            assert_image_rejected(
                read_screenshot_thumbnail(chat.clone(), name.to_owned(), source()).await,
                name,
            );
            assert_image_rejected(
                open_screenshot_original(chat.clone(), name.to_owned(), source()).await,
                name,
            );
        }
        require_success(end_screenshot_draft(chat, scope).await);
    });
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn drop_delivers_one_ordered_batch_with_offers_to_the_destination_window() {
    use tauri::Listener;

    let app = app();
    let main = window(&app, "main");
    let chat = window(&app, "chat-secondary");
    let (main_events, main_received) = std::sync::mpsc::channel::<String>();
    let (chat_events, chat_received) = std::sync::mpsc::channel();
    main.listen(DROPPED_FILES, move |event| {
        main_events.send(event.payload().to_owned()).unwrap();
    });
    chat.listen(DROPPED_FILES, move |event| {
        chat_events.send(event.payload().to_owned()).unwrap();
    });
    let folder = tempfile::tempdir().unwrap();
    let screenshot = folder.path().join("capture à.png");
    let document = folder.path().join("brief.pdf");
    let encoded = fixture_png(77);
    std::fs::write(&screenshot, &encoded).unwrap();
    std::fs::write(&document, b"test document").unwrap();
    let paths = vec![screenshot.clone(), document, screenshot];
    let destination = chat.as_ref().window();

    dispatch_file_drop(
        &destination,
        &WindowEvent::DragDrop(DragDropEvent::Drop {
            paths: paths.clone(),
            position: tauri::PhysicalPosition::new(0.0, 0.0),
        }),
    )
    .unwrap();

    #[derive(Deserialize)]
    struct Selection {
        path: PathBuf,
        offer: Option<String>,
    }
    let payload: Vec<Selection> =
        serde_json::from_str(&chat_received.recv_timeout(Duration::from_secs(1)).unwrap()).unwrap();
    assert_eq!(
        payload.iter().map(|p| &p.path).collect::<Vec<_>>(),
        paths.iter().collect::<Vec<_>>()
    );
    assert_eq!(
        chat_received.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Empty)
    );
    assert_eq!(
        main_received.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Empty)
    );

    // This first gesture has no open Chat editor. The paths are still delivered.
    assert!(payload.iter().all(|selection| selection.offer.is_none()));

    tauri::async_runtime::block_on(async {
        let scope = require_success(begin_screenshot_draft(chat.clone()).await);
        dispatch_file_drop(
            &destination,
            &WindowEvent::DragDrop(DragDropEvent::Drop {
                paths,
                position: tauri::PhysicalPosition::new(0.0, 0.0),
            }),
        )
        .unwrap();
        let payload: Vec<Selection> =
            serde_json::from_str(&chat_received.recv_timeout(Duration::from_secs(1)).unwrap())
                .unwrap();
        let offers = [0, 2].map(|index| payload[index].offer.clone().expect("screenshot offer"));
        assert_ne!(offers[0], offers[1]);
        let grants = require_success(
            claim_screenshot_draft_offers(chat.clone(), scope.clone(), offers.to_vec()).await,
        );
        assert_eq!(grants.len(), 2);
        let first = &grants[0];
        let second = &grants[1];
        assert_ne!(first, second);

        let draft_source = |grant: &str| draft_source(&scope, grant);
        let handle = require_success(
            open_screenshot_original(chat.clone(), "draft-open".to_owned(), draft_source(first))
                .await,
        );
        assert_original(get_original(&app, &chat, &handle), &encoded);
        assert_draft_denied(
            open_screenshot_original(main, "foreign-grant".to_owned(), draft_source(first)).await,
        );
        require_success(
            release_screenshot_draft_grants(chat.clone(), scope.clone(), vec![first.clone()]).await,
        );
        assert_not_served(get_original(&app, &chat, &handle), &encoded);
        assert_draft_denied(
            open_screenshot_original(
                chat.clone(),
                "released-grant".to_owned(),
                draft_source(first),
            )
            .await,
        );
        let second_handle = require_success(
            open_screenshot_original(
                chat.clone(),
                "remaining-grant".to_owned(),
                draft_source(second),
            )
            .await,
        );
        assert_original(get_original(&app, &chat, &second_handle), &encoded);
        require_success(end_screenshot_draft(chat.clone(), scope.clone()).await);
        assert_not_served(get_original(&app, &chat, &second_handle), &encoded);
        assert_draft_denied(
            open_screenshot_original(chat, "ended-scope".to_owned(), draft_source(second)).await,
        );
    });
}

fn paste_png(
    window: &WebviewWindow<MockRuntime>,
    scope: Option<&DraftScope>,
    pixels: &[u8; 8],
) -> (tempfile::TempPath, Option<DraftOffer>) {
    let paste = paste_image(
        window,
        scope,
        arboard::ImageData {
            width: 2,
            height: 1,
            bytes: Cow::Borrowed(pixels),
        },
    )
    .unwrap();
    let ClipboardPaste::Image { path, offer } = paste else {
        panic!("pasting RGBA did not return a PNG path");
    };
    let path = tempfile::TempPath::try_from_path(path).unwrap();
    assert!(path.is_absolute());
    let decoded = image::open(&path).unwrap().into_rgba8();
    assert_eq!(decoded.dimensions(), (2, 1));
    assert_eq!(decoded.as_raw(), pixels);
    (path, offer)
}

#[test]
fn clipboard_image_without_an_editor_returns_the_png_path() {
    let app = app();
    let chat = window(&app, "chat-secondary");
    let (_png, offer) = paste_png(&chat, None, &[12, 34, 56, 255, 78, 90, 12, 128]);
    assert!(offer.is_none());
}

#[test]
fn clipboard_offers_belong_to_the_window_and_editor_at_the_start_of_the_paste() {
    let app = app();
    let main = window(&app, "main");
    let chat = window(&app, "chat-secondary");
    let state = app.state::<ScreenshotState>();
    let pixels_main = [254, 31, 4, 255, 9, 8, 7, 255];
    let pixels_chat = [12, 34, 56, 255, 78, 90, 12, 128];

    tauri::async_runtime::block_on(async {
        let main_scope = require_success(begin_screenshot_draft(main.clone()).await);
        let chat_scope = require_success(begin_screenshot_draft(chat.clone()).await);
        let captured_main = state.draft_scope(main.label());
        let captured_chat = state.draft_scope(chat.label());
        let (png_main, main_offer) = paste_png(&main, captured_main.as_ref(), &pixels_main);
        let (png_chat, chat_offer) = paste_png(&chat, captured_chat.as_ref(), &pixels_chat);
        let main_offer = main_offer.expect("main editor receives its clipboard offer");
        let chat_offer = chat_offer.expect("secondary editor receives its clipboard offer");
        assert_ne!(main_offer, chat_offer);

        assert_draft_denied(
            claim_screenshot_draft_offers(
                main.clone(),
                main_scope.clone(),
                vec![chat_offer.clone()],
            )
            .await,
        );
        for (window, scope, offer, png) in [
            (&main, &main_scope, main_offer, png_main),
            (&chat, &chat_scope, chat_offer, png_chat),
        ] {
            let source = |grant: &str| draft_source(scope, grant);
            assert_draft_denied(
                open_screenshot_original(
                    window.clone(),
                    "unclaimed-paste".to_owned(),
                    source(&offer),
                )
                .await,
            );
            let grants = require_success(
                claim_screenshot_draft_offers(window.clone(), scope.clone(), vec![offer]).await,
            );
            let [grant]: [DraftGrant; 1] = grants.try_into().expect("one grant per paste");
            let handle = require_success(
                open_screenshot_original(
                    window.clone(),
                    "claimed-paste".to_owned(),
                    source(&grant),
                )
                .await,
            );
            assert_original(
                get_original(&app, window, &handle),
                &std::fs::read(&png).unwrap(),
            );
        }

        let new_scope = require_success(begin_screenshot_draft(chat.clone()).await);
        assert_ne!(new_scope, chat_scope);
        let (_png, stale_offer) = paste_png(&chat, captured_chat.as_ref(), &pixels_main);
        if let Some(offer) = stale_offer {
            assert_draft_denied(
                claim_screenshot_draft_offers(chat.clone(), new_scope.clone(), vec![offer]).await,
            );
        }
        let current = state.draft_scope(chat.label());
        let (_png, fresh_offer) = paste_png(&chat, current.as_ref(), &pixels_chat);
        let fresh_offer = fresh_offer.expect("another paste in the new editor can be claimed");
        let grants = require_success(
            claim_screenshot_draft_offers(chat, new_scope, vec![fresh_offer]).await,
        );
        assert_eq!(grants.len(), 1);
    });
}

fn assert_draft_denied<T>(result: Result<T, Failure>) {
    let failure = match result {
        Ok(_) => panic!("revoked or unrelated draft grant served an original"),
        Err(failure) => failure,
    };
    assert_eq!(
        serde_json::to_value(failure).unwrap(),
        serde_json::json!({ "kind": "draft_grant_unavailable" })
    );
}

#[test]
fn an_unclaimed_clipboard_offer_expires_without_another_gesture() {
    let app = app();
    let chat = window(&app, "chat-secondary");
    let state = app.state::<ScreenshotState>();
    let pixels = [12, 34, 56, 255, 78, 90, 12, 128];
    tauri::async_runtime::block_on(async {
        let scope = require_success(begin_screenshot_draft(chat.clone()).await);
        let captured = state.draft_scope(chat.label());
        let (_first_png, first) = paste_png(&chat, captured.as_ref(), &pixels);
        let (_second_png, second) = paste_png(&chat, captured.as_ref(), &pixels);
        let first = first.expect("the first native paste received an offer");
        let second = second.expect("the second native paste received an offer");
        let grants = require_success(
            claim_screenshot_draft_offers(chat.clone(), scope.clone(), vec![second]).await,
        );
        assert_eq!(grants.len(), 1);
        tokio::time::sleep(Duration::from_secs(16)).await;
        assert_draft_denied(claim_screenshot_draft_offers(chat, scope, vec![first]).await);
    });
}

#[cfg(windows)]
#[test]
fn windows_cannot_confirm_a_server_screenshot_via_unix_proof() {
    let app = app();
    let main = window(&app, "main");
    tauri::async_runtime::block_on(async {
        let response = require_success(
            exchange_screenshot_local_proof(
                main,
                "read-local-proof".to_owned(),
                ProofRequest {
                    socket_path: "/tmp/kent-999/kent/rpc/0000111122223333/rpc.sock".to_owned(),
                    root_id: "0000111122223333".to_owned(),
                    handshake_frame: vec![11],
                    verify_frame: vec![21],
                },
            )
            .await,
        );
        assert!(response.is_none());
    });
}

#[cfg(unix)]
fn proof_directory() -> tempfile::TempDir {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    let uid = rustix::process::getuid().as_raw();
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|value| !value.is_empty())
        .map_or_else(
            || std::env::temp_dir().join(format!("kent-{uid}")),
            PathBuf::from,
        );
    let root_id = format!(
        "{:016x}",
        u64::try_from(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )
        .unwrap()
    );
    let parents = base.join("kent").join("rpc");
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&parents)
        .unwrap();
    tempfile::Builder::new()
        .prefix(&root_id)
        .rand_bytes(0)
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in(&parents)
        .unwrap()
}

#[cfg(unix)]
fn proof_request(directory: &Path) -> ProofRequest {
    ProofRequest {
        socket_path: directory.join("rpc.sock").to_str().unwrap().to_owned(),
        root_id: directory.file_name().unwrap().to_str().unwrap().to_owned(),
        handshake_frame: vec![11, 12, 13],
        verify_frame: vec![21, 22, 23],
    }
}

#[cfg(unix)]
fn proof_listener(directory: &Path) -> (std::os::unix::net::UnixListener, ProofRequest) {
    use std::os::unix::fs::PermissionsExt;
    let request = proof_request(directory);
    let listener = std::os::unix::net::UnixListener::bind(&request.socket_path).unwrap();
    listener.set_nonblocking(true).unwrap();
    std::fs::set_permissions(&request.socket_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    (listener, request)
}

#[cfg(unix)]
#[test]
fn local_proof_refuses_wrong_address_root_and_modes_before_connecting() {
    use std::os::unix::fs::PermissionsExt;
    #[derive(Debug, Copy, Clone)]
    enum Case {
        Outside,
        Root,
        SocketMode,
        DirectoryMode,
        Symlink,
    }
    let app = app();
    let main = window(&app, "main");
    for case in [
        Case::Outside,
        Case::Root,
        Case::SocketMode,
        Case::DirectoryMode,
        Case::Symlink,
    ] {
        let directory = proof_directory();
        let outside = tempfile::tempdir().unwrap();
        let other = outside.path().join(directory.path().file_name().unwrap());
        std::fs::create_dir(&other).unwrap();
        std::fs::set_permissions(&other, std::fs::Permissions::from_mode(0o700)).unwrap();
        let (listener, mut request) =
            proof_listener(if matches!(case, Case::Outside | Case::Symlink) {
                &other
            } else {
                directory.path()
            });
        match case {
            Case::Outside => {}
            Case::Root => request.root_id = "0000111122223333".to_owned(),
            Case::SocketMode => std::fs::set_permissions(
                &request.socket_path,
                std::fs::Permissions::from_mode(0o660),
            )
            .unwrap(),
            Case::DirectoryMode => {
                std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o770))
                    .unwrap()
            }
            Case::Symlink => {
                let alias = directory.path().join("rpc.sock");
                std::os::unix::fs::symlink(&request.socket_path, &alias).unwrap();
                request.socket_path = alias.to_str().unwrap().to_owned();
            }
        }
        let result = tauri::async_runtime::block_on(async {
            tokio::time::timeout(
                Duration::from_secs(5),
                exchange_screenshot_local_proof(main.clone(), format!("{case:?}"), request),
            )
            .await
            .expect("address validation completed")
        });
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "connected on {case:?}"
        );
        assert!(require_success(result).is_none(), "{case:?}");
    }
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires a non-root Desktop test process and passwordless sudo for a fixture listener"]
fn local_proof_checks_linux_peer_uid_after_socket_owner() {
    use serde::Deserialize;
    use std::{
        os::unix::fs::{FileTypeExt, MetadataExt},
        process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    };

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    #[serde(tag = "phase", rename_all = "snake_case")]
    enum PeerStatus {
        Ready {
            listener_uid: u32,
            owner_uid: u32,
        },
        OwnerChanged {
            owner_uid: u32,
            owner_refused_before_connect: bool,
        },
        Observed {
            eof: bool,
            queue_empty: bool,
        },
    }

    struct Peer {
        process: Child,
        input: Option<ChildStdin>,
        output: BufReader<ChildStdout>,
    }

    impl Peer {
        fn status(&mut self) -> PeerStatus {
            let mut line = String::new();
            assert_ne!(
                self.output.read_line(&mut line).unwrap(),
                0,
                "peer exited before reporting its phase"
            );
            serde_json::from_str(&line).expect("peer status")
        }

        fn observe(&mut self) -> PeerStatus {
            self.input.as_mut().unwrap().write_all(b"1").unwrap();
            self.status()
        }
    }

    impl Drop for Peer {
        fn drop(&mut self) {
            drop(self.input.take());
            let _ = self.process.wait();
        }
    }

    let uid = rustix::process::getuid().as_raw();
    assert_ne!(uid, 0, "Desktop test must use a non-root UID");
    let directory = proof_directory();
    let mut process = Command::new("sudo")
        .args([
            "-n",
            "--",
            "/usr/bin/python3",
            "-I",
            "-u",
            "-c",
            include_str!("../testdata/screenshot_peer.py"),
            &proof_request(directory.path()).socket_path,
            &uid.to_string(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start privileged Unix peer fixture");
    let mut peer = Peer {
        input: process.stdin.take(),
        output: BufReader::new(process.stdout.take().unwrap()),
        process,
    };
    let ready = peer.status();
    let app = app();
    let main = window(&app, "main");
    let exchange = |phase, expected_owner| {
        let request = proof_request(directory.path());
        let socket = std::fs::symlink_metadata(&request.socket_path).unwrap();
        assert!(socket.file_type().is_socket());
        assert_eq!(socket.uid(), expected_owner);
        assert_eq!(socket.mode() & 0o777, 0o600);
        tauri::async_runtime::block_on(async {
            tokio::time::timeout(
                Duration::from_secs(5),
                exchange_screenshot_local_proof(main.clone(), phase, request),
            )
            .await
            .expect("exchange completed")
        })
    };
    assert_eq!(
        ready,
        PeerStatus::Ready {
            listener_uid: 0,
            owner_uid: 0
        }
    );
    eprintln!("Desktop uid={uid}; listener uid=0; initial socket owner uid=0");
    let owner_result = exchange("owner".to_owned(), 0);
    let owner_changed = peer.observe();
    assert_eq!(
        owner_changed,
        PeerStatus::OwnerChanged {
            owner_uid: uid,
            owner_refused_before_connect: true,
        }
    );
    eprintln!("owner check: no connection; socket owner is now uid={uid}");
    assert!(require_success(owner_result).is_none());
    let peer_result = exchange("peer".to_owned(), uid);
    assert!(require_success(peer_result).is_none());
    assert_eq!(
        peer.observe(),
        PeerStatus::Observed {
            eof: true,
            queue_empty: true
        }
    );
    assert!(peer.process.wait().unwrap().success());
    eprintln!("peer check: listener uid=0, socket owner uid={uid}, one accept, EOF before first byte, unconfirmed");
}

#[cfg(unix)]
#[test]
fn local_proof_exchanges_two_binary_frames_over_the_private_socket() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{
        handshake::server::{Callback, ErrorResponse, Request, Response},
        Message,
    };

    struct ProofHandshake;
    impl Callback for ProofHandshake {
        fn on_request(
            self,
            request: &Request,
            mut response: Response,
        ) -> Result<Response, ErrorResponse> {
            const SUBPROTOCOL: &str = "kent.screenshot-local-proof";
            assert_eq!(request.uri().path(), "/rpc");
            assert_eq!(
                request.headers()[http::header::SEC_WEBSOCKET_PROTOCOL],
                SUBPROTOCOL
            );
            response.headers_mut().insert(
                http::header::SEC_WEBSOCKET_PROTOCOL,
                http::HeaderValue::from_static(SUBPROTOCOL),
            );
            Ok(response)
        }
    }

    let app = app();
    let main = window(&app, "main");
    for reply_length in [3, 64 * 1024, 64 * 1024 + 1] {
        let directory = proof_directory();
        let (listener, request) = proof_listener(directory.path());
        let handshake = request.handshake_frame.clone();
        let verify = request.verify_frame.clone();
        let handshake_reply = vec![31, 32, 33];
        let proof_reply = vec![41; reply_length];

        tauri::async_runtime::block_on(async {
            let listener = tokio::net::UnixListener::from_std(listener).unwrap();
            let peer = async {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_hdr_async(stream, ProofHandshake)
                    .await
                    .unwrap();
                for (call, reply) in [(&handshake, &handshake_reply), (&verify, &proof_reply)] {
                    let Message::Binary(frame) = socket.next().await.unwrap().unwrap() else {
                        panic!("expected binary proof exchange");
                    };
                    assert_eq!(frame.as_ref(), call.as_slice());
                    socket.send(Message::binary(reply.clone())).await.unwrap();
                }
            };
            let exchange = async {
                let result = exchange_screenshot_local_proof(
                    main.clone(),
                    "read-local-proof".to_owned(),
                    request,
                )
                .await;
                if reply_length > 64 * 1024 {
                    match result {
                        Ok(None) => {}
                        Err(failure) => assert_eq!(
                            serde_json::to_value(failure).unwrap(),
                            serde_json::json!({ "kind": "transport_failure" })
                        ),
                        Ok(Some(_)) => panic!("accepted oversized proof response"),
                    }
                } else {
                    let response = require_success(result).expect("reachable private listener");
                    assert_eq!(response.handshake_frame, handshake_reply);
                    assert_eq!(response.verify_frame, proof_reply);
                }
            };
            tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(peer, exchange);
            })
            .await
            .expect("local proof exchange completed");
        });
    }
}

#[cfg(unix)]
#[test]
fn local_screenshot_check_refuses_another_file_at_the_confirmed_path() {
    use std::os::unix::fs::MetadataExt;

    let app = app();
    let main = window(&app, "main");
    let files = tempfile::tempdir().unwrap();
    let original = files.path().join("revision.png");
    let replacement = files.path().join("replacement.png");
    std::fs::write(&original, fixture_png(64)).unwrap();
    std::fs::write(&replacement, fixture_png(96)).unwrap();
    let metadata = std::fs::metadata(&original).unwrap();
    let words = |value: u64| IdentityWordPair {
        high: u32::try_from(value >> 32).unwrap(),
        low: u32::try_from(value & u64::from(u32::MAX)).unwrap(),
    };
    let source = || {
        LocalSource::Verified(LocalFile {
            path: original.to_str().unwrap().to_owned(),
            identity: FileIdentity {
                device: words(metadata.dev()),
                inode: words(metadata.ino()),
            },
        })
    };
    tauri::async_runtime::block_on(async {
        let confirmed = require_success(
            inspect_or_act_on_local_screenshot(
                main.clone(),
                "confirm-image".to_owned(),
                source(),
                LocalAction::Check,
            )
            .await,
        );
        assert!(confirmed);
        let LocalSource::Verified(mut mismatch) = source() else {
            unreachable!();
        };
        mismatch.identity.inode.high ^= 1 << 31;
        assert!(!require_success(
            inspect_or_act_on_local_screenshot(
                main.clone(),
                "mismatched-inode".to_owned(),
                LocalSource::Verified(mismatch),
                LocalAction::Check,
            )
            .await,
        ));
        std::fs::rename(replacement, &original).unwrap();
        let confirmed = require_success(
            inspect_or_act_on_local_screenshot(
                main,
                "recheck-image".to_owned(),
                source(),
                LocalAction::Check,
            )
            .await,
        );
        assert!(!confirmed);
    });
}

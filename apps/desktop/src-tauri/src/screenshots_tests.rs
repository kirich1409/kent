use super::*;
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use std::{
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, TcpListener},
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
    let mut image = Vec::new();
    PngEncoder::new(&mut image)
        .write_image(&[red, 21, 33, red, 81, 33], 2, 1, ExtendedColorType::Rgb8)
        .unwrap();
    image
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
    assert_eq!(headers[http::header::CONTENT_TYPE], "image/png");
    assert_eq!(headers[http::header::CACHE_CONTROL], "no-store");
    assert_eq!(
        headers[http::header::CONTENT_LENGTH]
            .to_str()
            .unwrap()
            .parse::<usize>()
            .unwrap(),
        expected.len()
    );
    assert_eq!(response.into_body(), expected);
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

#[test]
fn save_copy_writes_the_received_bytes() {
    tauri::async_runtime::block_on(async {
        let app = app();
        let chat = window(&app, "main");
        let save_dir = tempfile::tempdir().unwrap();
        let destination = save_dir.path().join("saved screenshot.png");
        let expected = fixture_png(28);
        let peer = TestBodyServer::new();
        let source = peer.source();
        let response = peer.reply(expected.clone(), expected.len());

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
        assert_eq!(std::fs::read(destination).unwrap(), expected);
    });
}

#[test]
fn incomplete_download_preserves_the_existing_file_and_cleans_up() {
    tauri::async_runtime::block_on(async {
        let app = app();
        let chat = window(&app, "main");
        let folder = tempfile::tempdir().unwrap();
        let destination = folder.path().join("previous.png");
        let previous = fixture_png(12);
        std::fs::write(&destination, &previous).unwrap();
        let complete = fixture_png(98);
        let peer = TestBodyServer::new();
        let source = peer.source();
        let response = peer.reply(complete[..complete.len() / 2].to_vec(), complete.len());
        let result = save_screenshot_copy(
            chat,
            "interrupted-save".to_owned(),
            source,
            destination.to_str().unwrap().to_owned(),
        )
        .await;
        assert_eq!(std::fs::read(&destination).unwrap(), previous);
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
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

        let draft_source = |grant: &str| {
            Source::Draft(DraftFile {
                kind: DraftSourceKind::Draft,
                scope: scope.clone(),
                grant: grant.to_owned(),
            })
        };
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

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn assert_draft_denied(result: Result<String, Failure>) {
    let failure = match result {
        Ok(_) => panic!("revoked or unrelated draft grant served an original"),
        Err(failure) => failure,
    };
    assert_eq!(
        serde_json::to_value(failure).unwrap(),
        serde_json::json!({ "kind": "draft_grant_unavailable" })
    );
}

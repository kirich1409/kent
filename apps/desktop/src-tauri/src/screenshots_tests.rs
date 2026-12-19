use super::*;
use crate::clipboard::{paste_image, ClipboardPaste};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use std::{
    borrow::Cow,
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
            let source = |grant| {
                Source::Draft(DraftFile {
                    kind: DraftSourceKind::Draft,
                    scope: scope.clone(),
                    grant,
                })
            };
            assert_draft_denied(
                open_screenshot_original(
                    window.clone(),
                    "unclaimed-paste".to_owned(),
                    source(offer.clone()),
                )
                .await,
            );
            let grants = require_success(
                claim_screenshot_draft_offers(window.clone(), scope.clone(), vec![offer]).await,
            );
            let [grant]: [DraftGrant; 1] = grants.try_into().expect("one grant per paste");
            let handle = require_success(
                open_screenshot_original(window.clone(), "claimed-paste".to_owned(), source(grant))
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
#[test]
fn local_proof_exchanges_two_binary_frames_over_the_private_socket() {
    use futures_util::{SinkExt, StreamExt};
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::net::UnixListener;
    use tokio_tungstenite::tungstenite::{
        handshake::server::{Request, Response},
        Message,
    };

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
    let directory = tempfile::Builder::new()
        .prefix(&root_id)
        .rand_bytes(0)
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in(&parents)
        .unwrap();
    let socket_path = directory.path().join("rpc.sock");
    let app = app();
    let main = window(&app, "main");
    tauri::async_runtime::block_on(async {
        let listener = UnixListener::bind(&socket_path).unwrap();
        std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        const SUBPROTOCOL: &str = "kent.screenshot-local-proof";
        const HANDSHAKE: &[u8] = &[11, 12, 13];
        const PROOF: &[u8] = &[21, 22, 23];
        const HANDSHAKE_REPLY: &[u8] = &[31, 32, 33];
        const PROOF_REPLY: &[u8] = &[41, 42, 43];

        let peer = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_hdr_async(
                stream,
                |request: &Request, mut response: Response| {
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
                },
            )
            .await
            .unwrap();
            for (call, reply) in [(HANDSHAKE, HANDSHAKE_REPLY), (PROOF, PROOF_REPLY)] {
                let Message::Binary(frame) = socket.next().await.unwrap().unwrap() else {
                    panic!("expected binary proof exchange");
                };
                assert_eq!(frame.as_ref(), call);
                socket.send(Message::binary(reply)).await.unwrap();
            }
        };
        let exchange = async {
            let response = require_success(
                exchange_screenshot_local_proof(
                    main,
                    "read-local-proof".to_owned(),
                    ProofRequest {
                        socket_path: socket_path.to_str().unwrap().to_owned(),
                        root_id,
                        handshake_frame: HANDSHAKE.to_vec(),
                        verify_frame: PROOF.to_vec(),
                    },
                )
                .await,
            )
            .expect("reachable private listener");
            assert_eq!(response.handshake_frame, HANDSHAKE_REPLY);
            assert_eq!(response.verify_frame, PROOF_REPLY);
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(peer, exchange);
        })
        .await
        .expect("local proof exchange completed");
    });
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

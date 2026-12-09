use std::ffi::{CString, c_void};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;
use std::{path::PathBuf, slice};

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use stillfail_shell::{Shell, sf_shell_call, sf_shell_start, sf_shell_stop};
use tokio_tungstenite::tungstenite::Message;

type Answer = Result<(Value, Option<Vec<u8>>), String>;

extern "C" fn complete(
    ctx: *mut c_void,
    _: u64,
    json: *const u8,
    json_len: usize,
    error: *const u8,
    error_len: usize,
    bytes: *const u8,
    bytes_len: usize,
    has_bytes: u8,
) {
    // The native callback borrows each buffer until it returns.
    let sender = unsafe { &*ctx.cast::<Sender<Answer>>() }.clone();
    let data = |ptr, len| {
        if len == 0 {
            Vec::new()
        } else {
            unsafe { slice::from_raw_parts(ptr, len) }.to_vec()
        }
    };
    let answer = if error_len > 0 {
        Err(String::from_utf8_lossy(&data(error, error_len)).into_owned())
    } else {
        let json = serde_json::from_slice(&data(json, json_len)).map_err(|error| error.to_string());
        json.map(|json| (json, (has_bytes != 0).then(|| data(bytes, bytes_len))))
    };
    let _ = sender.send(answer);
}

struct Native {
    shell: *mut Shell,
    sender: Option<Box<Sender<Answer>>>,
    answers: Receiver<Answer>,
    next_id: u64,
    dir: PathBuf,
}

impl Native {
    fn start() -> Self {
        let mut nonce = [0; 8];
        getrandom::fill(&mut nonce).unwrap();
        let dir = std::env::temp_dir().join(format!("shell-transport-{}", hex::encode(nonce)));
        std::fs::create_dir(&dir).unwrap();
        let path = CString::new(dir.to_str().unwrap()).unwrap();
        let (sender, answers) = channel();
        let mut sender = Box::new(sender);
        let shell = unsafe {
            sf_shell_start(
                path.as_ptr(),
                complete,
                (&mut *sender as *mut Sender<Answer>).cast(),
            )
        };
        assert!(!shell.is_null());
        Self {
            shell,
            sender: Some(sender),
            answers,
            next_id: 0,
            dir,
        }
    }

    fn start_call(&mut self, op: &str, args: Value, payload: Option<&[u8]>) {
        self.next_id += 1;
        let op = CString::new(op).unwrap();
        let json = args.to_string();
        let data = payload.unwrap_or_default();
        unsafe {
            sf_shell_call(
                self.shell,
                self.next_id,
                op.as_ptr(),
                json.as_ptr(),
                json.len(),
                data.as_ptr(),
                data.len(),
                u8::from(payload.is_some()),
            );
        }
    }

    fn answer(&mut self) -> Answer {
        match self.answers.recv_timeout(Duration::from_secs(5)) {
            Ok(answer) => answer,
            Err(error) => {
                // Shutdown runs in the background, so a late callback can still use this context.
                std::mem::forget(self.sender.take());
                panic!("missing shell answer: {error}");
            }
        }
    }

    fn call(&mut self, op: &str, args: Value) -> Answer {
        self.start_call(op, args, None);
        self.answer()
    }
}

impl Drop for Native {
    fn drop(&mut self) {
        unsafe { sf_shell_stop(self.shell) };
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn ws_duplex_incoming_bounds_count_frames_and_utf8_bytes() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let mut native = Native::start();
    for (accepted, frame, overflow) in [
        (1024, Message::binary(Vec::new()), Message::text("overflow")),
        (
            16,
            Message::text("π".repeat(512 * 1024)),
            Message::text("overflow"),
        ),
        (
            0,
            Message::binary(Vec::new()),
            Message::binary(vec![0; (16 * 1024 * 1024) + 1]),
        ),
    ] {
        let listener = rt
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let expected = frame.clone();
        let peer = rt.spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            for _ in 0..accepted {
                ws.send(frame.clone()).await.unwrap();
            }
            if accepted == 0 {
                // The decoder can reject the header while this peer is still writing the payload.
                // Check the exact terminal error on the shell even if TCP drops the unread bytes.
                if ws.send(overflow).await.is_ok() {
                    let _ = tokio::time::timeout(Duration::from_secs(3), ws.next()).await;
                }
                return;
            }
            ws.send(overflow).await.unwrap();
            match tokio::time::timeout(Duration::from_secs(3), ws.next()).await {
                Ok(Some(Ok(Message::Close(_)))) => {
                    let _ = ws.flush().await;
                }
                _ => panic!("the shell must close the socket before draining the full queue"),
            }
        });
        let (opened, _) = native
            .call(
                "ws.open",
                json!({ "url": format!("ws://{addr}/"), "binary": true, "duplex": true }),
            )
            .unwrap();
        let id = &opened["id"];
        rt.block_on(peer).unwrap();
        for _ in 0..accepted {
            let (reply, bytes) = native.call("ws.next", json!({ "id": id })).unwrap();
            match &expected {
                Message::Binary(_) => assert_eq!(
                    (reply, bytes),
                    (json!({ "binary": true }), Some(Vec::new()))
                ),
                Message::Text(text) => assert_eq!(reply["text"].as_str(), Some(text.as_str())),
                _ => unreachable!(),
            }
        }
        assert_eq!(
            native.call("ws.next", json!({ "id": id })).unwrap_err(),
            "websocket incoming queue overflow"
        );
        native.call("ws.close", json!({ "id": id })).unwrap();
    }
}

#[test]
fn ws_duplex_copies_the_binary_slice_before_returning_to_the_caller() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let listener = rt
        .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let peer = rt.spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    });
    let mut native = Native::start();
    let (opened, _) = native
        .call(
            "ws.open",
            json!({ "url": format!("ws://{addr}/"), "binary": true, "duplex": true }),
        )
        .unwrap();
    let mut backing = [9, 17, 34, 9];
    native.start_call(
        "ws.send",
        json!({ "id": opened["id"] }),
        Some(&backing[1..3]),
    );
    backing[1] = 35;
    assert_eq!(backing, [9, 35, 34, 9]);
    native.answer().unwrap();
    assert_eq!(rt.block_on(peer).unwrap(), Message::binary(vec![17, 34]));
    native
        .call("ws.close", json!({ "id": opened["id"] }))
        .unwrap();
}

#[test]
fn verified_storage_hashes_the_exact_owned_slice_and_rejects_tampering() {
    let mut native = Native::start();
    let key = "font-test";
    let mut backing = [9, 17, 34, 9];
    let digest = hex::encode(ring::digest::digest(&ring::digest::SHA256, &backing[1..3]).as_ref());
    native.start_call("storage.set", json!({ "key": key }), Some(&backing[1..3]));
    backing[1] = 35;
    native.answer().unwrap();
    let args = json!({ "key": key, "sha256": digest });
    assert_eq!(
        native.call("storage.get", args.clone()).unwrap(),
        (json!({ "verified": true }), Some(vec![17, 34]))
    );
    native.start_call("storage.set", json!({ "key": key }), Some(&backing[1..3]));
    native.answer().unwrap();
    assert_eq!(
        native.call("storage.get", args).unwrap(),
        (json!({ "damaged": true }), None)
    );
}

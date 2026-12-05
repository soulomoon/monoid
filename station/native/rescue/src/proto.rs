//! Wire protocol for `stillfail/rescue/1`:
//! `[u32 BE header_len][JSON header][optional raw body bytes (length in header.bodyLen)]`.

use std::io;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const RESCUE_ALPN: &[u8] = b"stillfail/rescue/1";
pub const MAX_REQ_HEADER_BYTES: usize = 1024 * 1024;
pub const MAX_RESP_HEADER_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_REQ_BODY_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_RESP_BODY_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestHead {
    pub op: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub body_len: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseHead {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub body_len: usize,
}

fn is_zero(v: &usize) -> bool {
    *v == 0
}

impl ResponseHead {
    pub fn ok_json(result: Value) -> Self {
        Self {
            ok: true,
            result: Some(result),
            error: None,
            body_len: 0,
        }
    }

    pub fn ok_with_body(result: Value, body_len: usize) -> Self {
        Self {
            ok: true,
            result: Some(result),
            error: None,
            body_len,
        }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            result: None,
            error: Some(msg.into()),
            body_len: 0,
        }
    }
}

pub async fn read_request<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<(RequestHead, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let head_len = u32::from_be_bytes(len_buf) as usize;
    if head_len == 0 || head_len > MAX_REQ_HEADER_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid request header length: {head_len}"),
        ));
    }
    let mut head_bytes = vec![0u8; head_len];
    r.read_exact(&mut head_bytes).await?;
    let head: RequestHead = serde_json::from_slice(&head_bytes)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("bad request json: {e}")))?;
    if head.body_len > MAX_REQ_BODY_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("request body too large: {}", head.body_len),
        ));
    }
    let mut body = vec![0u8; head.body_len];
    if head.body_len > 0 {
        r.read_exact(&mut body).await?;
    }
    Ok((head, body))
}

#[cfg(test)]
pub async fn write_request<W: AsyncWrite + Unpin>(
    w: &mut W,
    head: &RequestHead,
    body: &[u8],
) -> io::Result<()> {
    let mut h = head.clone();
    h.body_len = body.len();
    let head_bytes = serde_json::to_vec(&h)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    if head_bytes.len() > MAX_REQ_HEADER_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "request header too large",
        ));
    }
    w.write_all(&(head_bytes.len() as u32).to_be_bytes()).await?;
    w.write_all(&head_bytes).await?;
    if !body.is_empty() {
        w.write_all(body).await?;
    }
    w.flush().await
}

pub async fn write_response<W: AsyncWrite + Unpin>(
    w: &mut W,
    head: &ResponseHead,
    body: &[u8],
) -> io::Result<()> {
    let mut h = head.clone();
    h.body_len = body.len();
    let head_bytes = serde_json::to_vec(&h)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    if head_bytes.len() > MAX_RESP_HEADER_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "response header too large",
        ));
    }
    w.write_all(&(head_bytes.len() as u32).to_be_bytes()).await?;
    w.write_all(&head_bytes).await?;
    if !body.is_empty() {
        w.write_all(body).await?;
    }
    w.flush().await
}

#[cfg(test)]
pub async fn read_response<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<(ResponseHead, Vec<u8>)> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let head_len = u32::from_be_bytes(len_buf) as usize;
    if head_len == 0 || head_len > MAX_RESP_HEADER_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid response header length: {head_len}"),
        ));
    }
    let mut head_bytes = vec![0u8; head_len];
    r.read_exact(&mut head_bytes).await?;
    let head: ResponseHead = serde_json::from_slice(&head_bytes)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("bad response json: {e}")))?;
    if head.body_len > MAX_RESP_BODY_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("response body too large: {}", head.body_len),
        ));
    }
    let mut body = vec![0u8; head.body_len];
    if head.body_len > 0 {
        r.read_exact(&mut body).await?;
    }
    Ok((head, body))
}

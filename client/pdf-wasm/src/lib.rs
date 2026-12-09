#![deny(unsafe_code)]

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::{AlphaColor, Srgb};
use hayro::{PixmapSettings, RenderCache, RenderSettings};

/// Protocol ABI version checked by `pdf_worker.mjs` on startup.
pub const ABI_VERSION: u32 = 1;

/// Maximum request frame accepted by `prepare` (256 MiB PDF + header).
const MAX_REQUEST_BYTES: u32 = 256 * 1024 * 1024 + 64;
/// Maximum rasterized edge in pixels (matches Web host `PDF_MAX_PX = 4096`).
const MAX_EDGE_PX: u32 = 4096;
/// Default rasterized long edge when caller passes `max_px == 0`.
const DEFAULT_EDGE_PX: u32 = 1024;
/// Buffers larger than this are returned to the allocator after a request completes.
const RETAINED_BUFFER_BYTES: usize = 1024 * 1024;

const OPCODE_OPEN: u8 = 1;
const OPCODE_RENDER: u8 = 2;

struct WorkerState {
    pdf: Option<Rc<Pdf>>,
    input: Vec<u8>,
    output: Vec<u8>,
}

impl WorkerState {
    const fn new() -> Self {
        Self {
            pdf: None,
            input: Vec::new(),
            output: Vec::new(),
        }
    }

    #[cfg(test)]
    fn dispatch(&mut self) -> Result<Vec<u8>, String> {
        let Some(&opcode) = self.input.first() else {
            return Err("empty pdf worker request".to_string());
        };
        match opcode {
            OPCODE_OPEN => {
                // Move the request buffer in place so opening large PDFs does not double-allocate.
                let mut pdf_bytes = std::mem::take(&mut self.input);
                pdf_bytes.drain(..1);
                let (pdf, frame) = open_pdf_bytes(pdf_bytes)?;
                self.pdf = Some(pdf);
                Ok(frame)
            }
            OPCODE_RENDER => {
                let (page_index, max_px) = parse_render_request(&self.input)?;
                let pdf = self
                    .pdf
                    .clone()
                    .ok_or_else(|| "no pdf document is open".to_string())?;
                render_pdf_page(&pdf, page_index, max_px)
            }
            other => Err(format!("unknown pdf worker opcode: {other}")),
        }
    }
}

fn open_pdf_bytes(pdf_bytes: Vec<u8>) -> Result<(Rc<Pdf>, Vec<u8>), String> {
    if pdf_bytes.is_empty() {
        return Err("empty pdf input".to_string());
    }
    let pdf = Pdf::new(Arc::new(pdf_bytes)).map_err(|err| format!("pdf open failed: {err:?}"))?;
    let pages = pdf.pages();
    let count = pages.len();
    let mut frame = Vec::with_capacity(5 + count * 8);
    frame.push(1);
    frame.extend_from_slice(&(count as u32).to_le_bytes());
    for page in pages.iter() {
        let (w, h) = page.render_dimensions();
        let w = if w.is_finite() && w > 0.0 { w } else { 0.0 };
        let h = if h.is_finite() && h > 0.0 { h } else { 0.0 };
        frame.extend_from_slice(&w.to_le_bytes());
        frame.extend_from_slice(&h.to_le_bytes());
    }
    Ok((Rc::new(pdf), frame))
}

fn parse_render_request(input: &[u8]) -> Result<(usize, u32), String> {
    if input.len() != 9 {
        return Err("pdf render request needs page_index and max_px".to_string());
    }
    let page_index = u32::from_le_bytes([input[1], input[2], input[3], input[4]]) as usize;
    let max_px = u32::from_le_bytes([input[5], input[6], input[7], input[8]]);
    Ok((page_index, max_px))
}

fn render_pdf_page(pdf: &Pdf, page_index: usize, max_px: u32) -> Result<Vec<u8>, String> {
    let pages = pdf.pages();
    let page = pages
        .get(page_index)
        .ok_or_else(|| format!("pdf page {page_index} out of range ({})", pages.len()))?;

    let (logical_w, logical_h) = page.render_dimensions();
    if !logical_w.is_finite() || !logical_h.is_finite() || logical_w <= 0.0 || logical_h <= 0.0 {
        return Err(format!("invalid pdf page dimensions: {logical_w}x{logical_h}"));
    }

    let lim = (if max_px > 0 {
        max_px.min(MAX_EDGE_PX)
    } else {
        DEFAULT_EDGE_PX
    }) as f32;
    let long_edge = logical_w.max(logical_h);
    let mut scale = (lim / long_edge).clamp(0.05, 8.0);
    let raw_w = (logical_w * scale).max(1.0);
    let raw_h = (logical_h * scale).max(1.0);
    let clamp = (lim / raw_w).min(lim / raw_h).min(1.0);
    scale *= clamp;

    let cache = RenderCache::new();
    let interpreter_settings = InterpreterSettings::default();
    let render_settings = RenderSettings::default();
    let pixmap_settings = PixmapSettings {
        x_scale: scale,
        y_scale: scale,
        bg_color: AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 255),
    };
    let pixmap = hayro::render(
        page,
        &cache,
        &interpreter_settings,
        &render_settings,
        &pixmap_settings,
    );

    let width_px = u32::from(pixmap.width());
    let height_px = u32::from(pixmap.height());
    let pixels = pixmap.data_as_u8_slice();

    let mut frame = Vec::with_capacity(17 + pixels.len());
    frame.push(1);
    frame.extend_from_slice(&width_px.to_le_bytes());
    frame.extend_from_slice(&height_px.to_le_bytes());
    frame.extend_from_slice(&logical_w.to_le_bytes());
    frame.extend_from_slice(&logical_h.to_le_bytes());
    frame.extend_from_slice(pixels);
    Ok(frame)
}

std::thread_local! {
    static STATE: RefCell<WorkerState> = const { RefCell::new(WorkerState::new()) };
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn abi_version() -> u32 {
    ABI_VERSION
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn prepare(len: u32) -> *mut u8 {
    if len > MAX_REQUEST_BYTES {
        return std::ptr::null_mut();
    }
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        if state.output.capacity() > RETAINED_BUFFER_BYTES {
            state.output = Vec::new();
        } else {
            state.output.clear();
        }
        state.input.clear();
        state.input.resize(len as usize, 0);
        state.input.as_mut_ptr()
    })
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn invoke() -> u32 {
    // Take input and Rc<Pdf> out of the RefCell before calling into Hayro so a single-page trap
    // cannot leave the RefCell permanently borrowed for subsequent requests.
    enum Job {
        Open(Vec<u8>),
        Render(Rc<Pdf>, usize, u32),
        Err(String),
    }
    let job = STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        let res = match state.input.first().copied() {
            Some(OPCODE_OPEN) => {
                let mut bytes = std::mem::take(&mut state.input);
                bytes.drain(..1);
                Job::Open(bytes)
            }
            Some(OPCODE_RENDER) => match parse_render_request(&state.input) {
                Ok((page_index, max_px)) => match state.pdf.clone() {
                    Some(pdf) => Job::Render(pdf, page_index, max_px),
                    None => Job::Err("no pdf document is open".to_string()),
                },
                Err(e) => Job::Err(e),
            },
            Some(other) => Job::Err(format!("unknown pdf worker opcode: {other}")),
            None => Job::Err("empty pdf worker request".to_string()),
        };
        if state.input.capacity() > RETAINED_BUFFER_BYTES {
            state.input = Vec::new();
        } else {
            state.input.clear();
        }
        res
    });

    let outcome = match job {
        Job::Open(bytes) => open_pdf_bytes(bytes).map(|(pdf, frame)| (Some(pdf), frame)),
        Job::Render(pdf, page_index, max_px) => {
            render_pdf_page(&pdf, page_index, max_px).map(|frame| (None, frame))
        }
        Job::Err(e) => Err(e),
    };

    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        let frame = match outcome {
            Ok((new_pdf, ok)) => {
                if let Some(pdf) = new_pdf {
                    state.pdf = Some(pdf);
                }
                ok
            }
            Err(err) => {
                let mut out = Vec::with_capacity(1 + err.len());
                out.push(0);
                out.extend_from_slice(err.as_bytes());
                out
            }
        };
        state.output = frame;
        state.output.len() as u32
    })
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const u8 {
    STATE.with(|cell| cell.borrow().output.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_sample_pdf() -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
        let mut offsets = vec![0usize];
        let mut push_obj = |body: &str| {
            offsets.push(out.len());
            let id = offsets.len() - 1;
            out.extend_from_slice(format!("{id} 0 obj\n{body}\nendobj\n").as_bytes());
        };
        push_obj("<< /Type /Catalog /Pages 2 0 R >>");
        push_obj("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
        push_obj(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] \
             /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
        );
        // Page 2 rotated 90 degrees with CropBox
        push_obj(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /CropBox [10 10 190 90] /Rotate 90 \
             /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
        );
        push_obj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
        let p1 = "0.1 0.3 0.8 rg 10 10 80 40 re f 0 0 0 rg BT /F1 16 Tf 20 65 Td (Hello) Tj ET";
        push_obj(&format!("<< /Length {} >>\nstream\n{p1}\nendstream", p1.len()));
        let p2 = "0.8 0.2 0.2 rg 20 20 60 40 re f";
        push_obj(&format!("<< /Length {} >>\nstream\n{p2}\nendstream", p2.len()));
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()).as_bytes());
        for off in offsets.iter().skip(1) {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                offsets.len()
            )
            .as_bytes(),
        );
        out
    }

    #[test]
    fn open_and_render_multipage_pdf_including_rotation_and_errors() {
        let mut st = WorkerState::new();
        let pdf = build_sample_pdf();

        // Open
        st.input = Vec::with_capacity(1 + pdf.len());
        st.input.push(OPCODE_OPEN);
        st.input.extend_from_slice(&pdf);
        let resp = st.dispatch().expect("open sample pdf");
        assert_eq!(resp[0], 1);
        let count = u32::from_le_bytes(resp[1..5].try_into().unwrap());
        assert_eq!(count, 2);
        let w0 = f32::from_le_bytes(resp[5..9].try_into().unwrap());
        let h0 = f32::from_le_bytes(resp[9..13].try_into().unwrap());
        assert_eq!((w0, h0), (200.0, 100.0));
        // Page 2 has CropBox 180x80 rotated 90 -> 80x180
        let w1 = f32::from_le_bytes(resp[13..17].try_into().unwrap());
        let h1 = f32::from_le_bytes(resp[17..21].try_into().unwrap());
        assert_eq!((w1, h1), (80.0, 180.0));

        // Render page 0 at max_px = 400
        st.input = vec![OPCODE_RENDER, 0, 0, 0, 0, 0x90, 0x01, 0, 0];
        let r0 = st.dispatch().expect("render page 0");
        assert_eq!(r0[0], 1);
        let pw = u32::from_le_bytes(r0[1..5].try_into().unwrap());
        let ph = u32::from_le_bytes(r0[5..9].try_into().unwrap());
        assert_eq!((pw, ph), (400, 200));
        assert_eq!(r0.len(), 17 + (pw * ph * 4) as usize);
        // Verify non-blank (contains non-white pixels from blue rect + text)
        assert!(r0[17..].chunks_exact(4).any(|px| px != [255, 255, 255, 255]));

        // Corrupt PDF returns Err
        st.input = b"\x01not a pdf".to_vec();
        assert!(st.dispatch().is_err());
    }
}

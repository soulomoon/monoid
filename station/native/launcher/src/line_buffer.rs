//! Newline-ended lines read off a byte stream (Node's control socket or pipe, the launcher's own pipe): each line is
//! handed out as a slice of the buffer, the bytes before the last newline dropped once per read rather than once per
//! line, and a line not ended yet is scanned only past what earlier reads already scanned.

/// What was read after the last whole line, and how much of it holds no newline.
#[derive(Default)]
pub struct LineBuffer {
    pending: Vec<u8>,
    /// `pending[..scanned]` holds no newline.
    scanned: usize,
}

impl LineBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    /// What a launcher before handed on: scanned from its start, since it may hold whole lines.
    pub fn from_pending(pending: Vec<u8>) -> Self {
        Self { pending, scanned: 0 }
    }

    /// The bytes not yet given out as a line.
    #[cfg_attr(windows, allow(dead_code))]
    pub fn pending(&self) -> &[u8] {
        &self.pending
    }

    #[cfg_attr(unix, allow(dead_code))]
    pub fn into_inner(self) -> Vec<u8> {
        self.pending
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.pending.extend_from_slice(bytes);
    }

    /// Each whole line (its newline included), in order.
    pub fn drain_lines(&mut self, mut on_line: impl FnMut(&[u8])) {
        let mut consumed = 0;
        let mut scan = self.scanned;
        while let Some(at) = self.pending[scan..].iter().position(|&b| b == b'\n') {
            let end = scan + at + 1;
            on_line(&self.pending[consumed..end]);
            consumed = end;
            scan = end;
        }
        if consumed > 0 {
            self.pending.drain(..consumed);
        }
        self.scanned = self.pending.len();
    }
}

#[cfg(test)]
mod tests {
    use super::LineBuffer;

    fn lines(buf: &mut LineBuffer) -> Vec<Vec<u8>> {
        let mut out = vec![];
        buf.drain_lines(|line| out.push(line.to_vec()));
        out
    }

    #[test]
    fn a_burst_of_ten_thousand_lines_comes_out_in_order() {
        let mut buf = LineBuffer::new();
        let mut burst = vec![];
        for i in 0..10_000 {
            burst.extend_from_slice(format!("{{\"n\":{i}}}\n").as_bytes());
        }
        buf.push(&burst);
        let out = lines(&mut buf);
        assert_eq!(out.len(), 10_000);
        for (i, line) in out.iter().enumerate() {
            assert_eq!(line, format!("{{\"n\":{i}}}\n").as_bytes());
        }
        assert!(buf.pending().is_empty());
        assert_eq!(buf.scanned, 0);
    }

    #[test]
    fn a_line_over_a_mebibyte_in_4_kib_reads_is_scanned_once() {
        let mut line = vec![b'x'; (1 << 20) + 123];
        line.push(b'\n');
        let mut buf = LineBuffer::new();
        let mut out = vec![];
        for chunk in line.chunks(4096) {
            buf.push(chunk);
            buf.drain_lines(|l| out.push(l.to_vec()));
            if out.is_empty() {
                assert_eq!(buf.scanned, buf.pending().len());
            }
        }
        assert_eq!(out, vec![line]);
        assert!(buf.pending().is_empty());
        assert_eq!(buf.scanned, 0);
    }

    #[test]
    fn handed_on_bytes_with_a_whole_line_give_it_and_keep_the_rest() {
        let mut buf = LineBuffer::from_pending(b"{\"a\":1}\n{\"b\":".to_vec());
        assert_eq!(lines(&mut buf), vec![b"{\"a\":1}\n".to_vec()]);
        assert_eq!(buf.pending(), b"{\"b\":");
        buf.push(b"2}\n{\"c\"");
        assert_eq!(lines(&mut buf), vec![b"{\"b\":2}\n".to_vec()]);
        assert_eq!(buf.into_inner(), b"{\"c\"".to_vec());
    }

    #[test]
    fn into_inner_keeps_a_line_not_ended() {
        let mut buf = LineBuffer::new();
        buf.push(b"one\ntwo\nthr");
        assert_eq!(lines(&mut buf), vec![b"one\n".to_vec(), b"two\n".to_vec()]);
        buf.push(b"ee");
        assert!(lines(&mut buf).is_empty());
        assert_eq!(buf.scanned, 5);
        assert_eq!(buf.into_inner(), b"three".to_vec());
    }

    #[test]
    fn empty_lines_and_reads_without_bytes() {
        let mut buf = LineBuffer::new();
        assert!(lines(&mut buf).is_empty());
        buf.push(b"\n\n");
        assert_eq!(lines(&mut buf), vec![b"\n".to_vec(), b"\n".to_vec()]);
    }
}

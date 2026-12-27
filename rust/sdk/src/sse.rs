#[derive(Default)]
pub(crate) struct SseDecoder {
    buffer: Vec<u8>,
    data: Vec<String>,
    skip_lf: bool,
}

impl SseDecoder {
    /// Decode complete SSE events from a chunk. An event without a terminating
    /// blank line is intentionally left unfinished and is discarded at EOF.
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, String> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();

        loop {
            if self.skip_lf && !self.buffer.is_empty() {
                if self.buffer.first() == Some(&b'\n') {
                    self.buffer.drain(..1);
                }
                self.skip_lf = false;
            }

            let Some(index) = self
                .buffer
                .iter()
                .position(|byte| matches!(byte, b'\r' | b'\n'))
            else {
                break;
            };
            let delimiter = self.buffer[index];
            let line: Vec<u8> = self.buffer.drain(..index).collect();
            self.buffer.drain(..1);
            if delimiter == b'\r' {
                self.skip_lf = true;
            }
            if let Some(event) = self.consume_line(&line)? {
                events.push(event);
            }
        }

        Ok(events)
    }

    fn consume_line(&mut self, line: &[u8]) -> Result<Option<String>, String> {
        let line =
            std::str::from_utf8(line).map_err(|_| "SSE stream is not valid UTF-8".to_string())?;
        if line.is_empty() {
            if self.data.is_empty() {
                return Ok(None);
            }
            let event = self.data.join("\n");
            self.data.clear();
            return Ok(Some(event));
        }
        if line.starts_with(':') {
            return Ok(None);
        }
        if let Some(value) = line.strip_prefix("data:") {
            let value = value.strip_prefix(' ').unwrap_or(value);
            self.data.push(value.to_string());
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::SseDecoder;

    #[test]
    fn decodes_split_utf8_and_all_newline_styles() {
        for newline in ["\n", "\r", "\r\n"] {
            let input = format!(
                ": comment{newline}{newline}data: {{\"text\":\"🌸 café\"}}{newline}{newline}data: [DONE]{newline}{newline}"
            );
            let mut decoder = SseDecoder::default();
            let mut events = Vec::new();
            for byte in input.as_bytes() {
                events.extend(decoder.push(&[*byte]).unwrap());
            }
            assert_eq!(
                events,
                ["{\"text\":\"🌸 café\"}", "[DONE]"],
                "newline style {newline:?}"
            );
        }
    }

    #[test]
    fn joins_multiline_data_and_discards_incomplete_eof_event() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.push(b"data: one\ndata: two\n\n").unwrap() == ["one\ntwo"]);
        assert!(decoder.push(b"data: unfinished").unwrap().is_empty());
    }
}

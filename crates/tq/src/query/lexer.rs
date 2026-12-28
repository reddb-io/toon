use super::ast::{AssignOp, BinaryOp};

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Token {
    Alternative,
    Assign(AssignOp),
    Colon,
    Comma,
    Dot,
    DotDot,
    EqualEqual,
    Greater,
    GreaterEqual,
    FieldDot,
    Format(String),
    Ident(String),
    LBrace,
    LBracket,
    LParen,
    Less,
    LessEqual,
    Minus,
    NotEqual,
    Number(String),
    Pipe,
    Plus,
    Percent,
    Question,
    RBrace,
    RBracket,
    RParen,
    Semicolon,
    Slash,
    Star,
    String(Vec<StringPart>),
    Variable(String),
}

/// A string literal is a sequence of parts: jq interpolates `\(…)` inside one,
/// so the lexer reports the text and the interpolations separately rather than
/// decoding the literal whole.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum StringPart {
    /// Text between interpolations, with its escapes already decoded.
    Literal(String),
    /// The unparsed source of one `\(…)`.
    Interpolation(String),
}

pub(super) fn lex(query: &str) -> Result<Vec<Token>, String> {
    let mut tokens = Vec::new();
    let mut chars = query.char_indices().peekable();

    while let Some((index, c)) = chars.next() {
        let token = match c {
            c if c.is_whitespace() => continue,
            ':' => Token::Colon,
            ',' => Token::Comma,
            '.' if chars.next_if(|&(_, c)| c == '.').is_some() => Token::DotDot,
            '.' if chars.peek().is_some_and(|&(_, c)| is_ident_start(c)) => Token::FieldDot,
            '.' => Token::Dot,
            '?' => Token::Question,
            '(' => Token::LParen,
            ')' => Token::RParen,
            '[' => Token::LBracket,
            ']' => Token::RBracket,
            '{' => Token::LBrace,
            '}' => Token::RBrace,
            ';' => Token::Semicolon,
            '!' if chars.next_if(|&(_, c)| c == '=').is_some() => Token::NotEqual,
            '!' => return Err("expected `=`".to_owned()),
            '=' | '<' | '>' => match (c, chars.next_if(|&(_, next)| next == '=').is_some()) {
                ('=', true) => Token::EqualEqual,
                ('=', false) => Token::Assign(AssignOp::Set),
                ('<', true) => Token::LessEqual,
                ('<', false) => Token::Less,
                (_, true) => Token::GreaterEqual,
                (_, false) => Token::Greater,
            },
            '|' | '+' | '-' | '*' | '%' | '/' => {
                use AssignOp::Arithmetic;
                let (plain, assign) = match c {
                    '|' => (Token::Pipe, AssignOp::Update),
                    '+' => (Token::Plus, Arithmetic(BinaryOp::Add)),
                    '-' => (Token::Minus, Arithmetic(BinaryOp::Subtract)),
                    '*' => (Token::Star, Arithmetic(BinaryOp::Multiply)),
                    '%' => (Token::Percent, Arithmetic(BinaryOp::Modulo)),
                    _ if chars.next_if(|&(_, next)| next == '/').is_some() => {
                        (Token::Alternative, AssignOp::Alternative)
                    }
                    _ => (Token::Slash, Arithmetic(BinaryOp::Divide)),
                };
                if chars.next_if(|&(_, next)| next == '=').is_some() {
                    Token::Assign(assign)
                } else {
                    plain
                }
            }
            '"' => {
                let (parts, end) = read_string(query, index)?;
                while chars.next_if(|&(i, _)| i < end).is_some() {}
                Token::String(parts)
            }
            c if c.is_ascii_digit() => {
                while chars
                    .next_if(|&(_, c)| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E'))
                    .is_some()
                {}
                let end = chars.peek().map_or(query.len(), |&(i, _)| i);
                Token::Number(query[index..end].to_owned())
            }
            c if c == '$' || c == '@' || is_ident_start(c) => {
                let start = if is_ident_start(c) {
                    index
                } else {
                    let Some((i, _)) = chars.next_if(|&(_, c)| is_ident_start(c)) else {
                        let kind = if c == '$' { "variable" } else { "format" };
                        return Err(format!("expected {kind} name after `{c}`"));
                    };
                    i
                };
                while chars.next_if(|&(_, c)| is_ident_continue(c)).is_some() {}
                let end = chars.peek().map_or(query.len(), |&(i, _)| i);
                let name = query[start..end].to_owned();
                match c {
                    '$' => Token::Variable(name),
                    '@' => Token::Format(name),
                    _ => Token::Ident(name),
                }
            }
            _ => return Err(format!("unsupported character `{c}`")),
        };
        tokens.push(token);
    }
    Ok(tokens)
}

/// Reads the literal opening at `start`, returning its parts and the index one
/// past its closing quote. Only ASCII delimiters end a part, so scanning bytes
/// never splits a multi-byte character.
fn read_string(query: &str, start: usize) -> Result<(Vec<StringPart>, usize), String> {
    let bytes = query.as_bytes();
    let mut parts = Vec::new();
    let mut text = start + 1;
    let mut index = start + 1;

    while index < bytes.len() {
        match bytes[index] {
            // `\(` opens an interpolation; every other escape belongs to the
            // surrounding text and is decoded with it.
            b'\\' if bytes.get(index + 1) == Some(&b'(') => {
                push_literal(&mut parts, &query[text..index])?;
                let (source, end) = read_interpolation(query, index + 1)?;
                parts.push(StringPart::Interpolation(source));
                text = end;
                index = end;
            }
            b'\\' => index += 2,
            b'"' => {
                push_literal(&mut parts, &query[text..index])?;
                return Ok((parts, index + 1));
            }
            _ => index += 1,
        }
    }
    Err("unterminated string literal".to_owned())
}

/// Decodes one run of literal text, which JSON escaping already describes.
fn push_literal(parts: &mut Vec<StringPart>, raw: &str) -> Result<(), String> {
    if raw.is_empty() {
        return Ok(());
    }
    let value = serde_json::from_str(&format!("\"{raw}\""))
        .map_err(|error| format!("invalid string literal: {error}"))?;
    parts.push(StringPart::Literal(value));
    Ok(())
}

/// Reads the source of one interpolation, from its `(` to the matching `)`.
/// Nested strings are read whole so a `)` inside one cannot close it.
fn read_interpolation(query: &str, open: usize) -> Result<(String, usize), String> {
    let bytes = query.as_bytes();
    let mut depth = 1usize;
    let mut index = open + 1;

    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                index = read_string(query, index)?.1;
                continue;
            }
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Ok((query[open + 1..index].to_owned(), index + 1));
                }
            }
            _ => {}
        }
        index += 1;
    }
    Err("unterminated string interpolation".to_owned())
}

fn is_ident_start(character: char) -> bool {
    character == '_' || character.is_ascii_alphabetic()
}

fn is_ident_continue(character: char) -> bool {
    is_ident_start(character) || character.is_ascii_digit() || character == '-'
}

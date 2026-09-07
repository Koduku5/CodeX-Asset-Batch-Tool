import { MAX_REVISION_PROMPT_CHARS } from "../image-revision/constants.mjs";
import crypto from "node:crypto";

const EXEC_IMAGEGEN_CALL = "tools.image_gen__imagegen";

const exactPrompt = (value) => {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_REVISION_PROMPT_CHARS) {
    throw new Error("ImageGen 工具调用 prompt 不是受支持的非空字符串");
  }
  return value;
};

const decodeTemplateLiteral = (literal) => {
  const body = literal.slice(1, -1);
  if (body.includes("${")) {
    throw new Error("ImageGen 工具调用使用了动态模板表达式，无法建立提示词证据");
  }
  let decoded = "";
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character !== "\\") {
      decoded += character;
      continue;
    }
    index += 1;
    if (index >= body.length) throw new Error("ImageGen 工具调用的模板字符串转义无效");
    const escaped = body[index];
    const simpleEscapes = {
      "`": "`", "\\": "\\", "$": "$", n: "\n", r: "\r", t: "\t",
      b: "\b", f: "\f", v: "\v", "0": "\0",
    };
    if (Object.hasOwn(simpleEscapes, escaped)) {
      decoded += simpleEscapes[escaped];
    } else if (escaped === "\n") {
      // JavaScript line continuation contributes no character.
    } else if (escaped === "\r" && body[index + 1] === "\n") {
      index += 1;
    } else {
      throw new Error("ImageGen 工具调用包含不受支持的模板字符串转义");
    }
  }
  return decoded;
};

const splitTopLevelStatements = (source) => {
  const statements = [];
  let start = 0;
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  let depth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "(" || character === "[" || character === "{") depth += 1;
    if (character === ")" || character === "]" || character === "}") depth -= 1;
    if (character === ";" && depth === 0) {
      statements.push(source.slice(start, index));
      start = index + 1;
    }
  }
  statements.push(source.slice(start));
  return statements;
};

const readStaticStringLiteral = (source, start) => {
  const quote = source[start];
  if (quote !== '"' && quote !== "`") return null;
  let escaped = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character !== quote) continue;
    const literal = source.slice(start, index + 1);
    try {
      return {
        end: index + 1,
        value: quote === "`" ? decodeTemplateLiteral(literal) : JSON.parse(literal),
      };
    } catch {
      return null;
    }
  }
  return null;
};

// Resolve only immutable string literals and `+` concatenation. Session source
// is never evaluated or imported.
const resolveStaticStringExpression = (source, constants) => {
  if (typeof source !== "string" || source.length > MAX_REVISION_PROMPT_CHARS * 16) return null;
  let index = 0;
  let value = "";
  let terms = 0;
  const skipWhitespace = () => {
    while (/\s/u.test(source[index] ?? "")) index += 1;
  };
  while (index < source.length) {
    skipWhitespace();
    const literal = readStaticStringLiteral(source, index);
    if (literal) {
      value += literal.value;
      index = literal.end;
    } else {
      const identifier = source.slice(index).match(/^[A-Za-z_$][\w$]*/u)?.[0];
      if (!identifier || !constants.has(identifier)) return null;
      value += constants.get(identifier);
      index += identifier.length;
    }
    terms += 1;
    if (terms > 256 || value.length > MAX_REVISION_PROMPT_CHARS) return null;
    skipWhitespace();
    if (index === source.length) return value;
    if (source[index] !== "+") return null;
    index += 1;
  }
  return null;
};

const staticStringConstants = (source) => {
  const constants = new Map();
  const invalid = new Set();
  for (const rawStatement of splitTopLevelStatements(source)) {
    const statement = rawStatement.replace(/^\s*(?:(?:\/\/[^\r\n]*)(?:\r?\n|$)\s*)*/u, "");
    const match = statement.match(/^const\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/u);
    if (!match) continue;
    const [, name, expression] = match;
    if (constants.has(name) || invalid.has(name)) {
      constants.delete(name);
      invalid.add(name);
      continue;
    }
    const value = resolveStaticStringExpression(expression, constants);
    if (value === null) invalid.add(name);
    else constants.set(name, value);
  }
  return constants;
};

export const submittedPromptFromExecInput = (input) => {
  if (typeof input !== "string") return null;
  const callCount = input.split(EXEC_IMAGEGEN_CALL).length - 1;
  if (callCount !== 1) return null;
  const callStart = input.indexOf(EXEC_IMAGEGEN_CALL);
  const source = input.slice(callStart);
  const promptMatch = source.match(
    /(?:\bprompt|"prompt")\s*:\s*(`(?:\\[\s\S]|[^\\`])*`|"(?:\\.|[^"\\])*")/u,
  );
  if (!promptMatch) {
    const constants = staticStringConstants(input.slice(0, callStart));
    const usesPromptShorthand = /\(\s*\{\s*prompt\s*(?=[,}])/u.test(source);
    if (!usesPromptShorthand || !constants.has("prompt")) return null;
    return exactPrompt(constants.get("prompt"));
  }
  let prompt;
  try {
    prompt = promptMatch[1][0] === "`"
      ? decodeTemplateLiteral(promptMatch[1])
      : JSON.parse(promptMatch[1]);
  } catch {
    return null;
  }
  return exactPrompt(prompt);
};

const MAX_STRUCTURED_PNG_BYTES = 64 * 1024 * 1024;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

export const encodedPngSha256 = (encoded) => {
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null;
  const estimatedBytes = Math.floor((encoded.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > MAX_STRUCTURED_PNG_BYTES) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length <= 0 || bytes.length > MAX_STRUCTURED_PNG_BYTES) return null;
  return crypto.createHash("sha256").update(bytes).digest("hex");
};

const structuredPngSha256 = (imageUrl) => {
  if (typeof imageUrl !== "string" || !imageUrl.startsWith(PNG_DATA_URL_PREFIX)) return null;
  return encodedPngSha256(imageUrl.slice(PNG_DATA_URL_PREFIX.length));
};

export const outputReferencesSavedPath = (output, savedPath, expectedSha256 = null) => {
  const blocks = Array.isArray(output) ? output : null;
  const text = blocks
    ? blocks
      .filter((item) => item?.type === "input_text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n")
    : output;
  if (typeof text !== "string") return false;
  const variants = new Set([
    savedPath,
    savedPath.replaceAll("\\", "/"),
    savedPath.replaceAll("\\", "\\\\"),
  ]);
  const exactPathReferenced = [...variants].some((candidate) => text.includes(candidate));
  if (!blocks) {
    return exactPathReferenced
      && text.includes('"output_hint"')
      && text.includes('"image_url"');
  }
  const images = blocks.filter((item) => item?.type === "input_image");
  if (images.length === 0) {
    return exactPathReferenced
      && text.includes('"output_hint"')
      && text.includes('"image_url"');
  }
  if (images.length !== 1) return false;
  const imageSha256 = structuredPngSha256(images[0].image_url);
  if (!imageSha256) return false;
  if (expectedSha256 && imageSha256 !== expectedSha256) return false;
  const declaresSavedPath = /(?:output_hint|saved|\.png)/iu.test(text);
  return (!declaresSavedPath || exactPathReferenced)
    && (Boolean(expectedSha256) || exactPathReferenced);
};

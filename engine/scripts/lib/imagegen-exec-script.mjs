import { MAX_REVISION_PROMPT_CHARS } from "./image-revision/constants.mjs";

const exactPrompt = (value) => {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_REVISION_PROMPT_CHARS) {
    throw new Error("ImageGen exec prompt 不是受支持的非空字符串");
  }
  return value;
};

const exactReferencePaths = (value) => {
  if (!Array.isArray(value) || value.length > 5) {
    throw new Error("ImageGen exec 参考图列表无效");
  }
  return value.map((candidate) => {
    if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) {
      throw new Error("ImageGen exec 参考图路径无效");
    }
    return candidate;
  });
};

/**
 * Produce the only supported Codex exec body for an ImageGen claim.
 *
 * Keeping the prompt as a JSON string literal gives the persistence layer an
 * immutable session-log value to bind to the returned PNG. `generatedImage`
 * preserves the structured image block and saved-path hint; serializing the
 * result as text would truncate a normal PNG before that hint is emitted.
 */
export const makeImagegenExecScript = ({ prompt, referencedImagePaths = [] }) => {
  const references = exactReferencePaths(referencedImagePaths);
  const request = {
    prompt: exactPrompt(prompt),
    ...(references.length ? { referenced_image_paths: references } : {}),
  };
  return [
    '// @exec: {"yield_time_ms": 120000, "max_output_tokens": 2000}',
    `const result = await tools.image_gen__imagegen(${JSON.stringify(request)});`,
    "generatedImage(result);",
  ].join("\n");
};

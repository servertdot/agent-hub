// Keep Ink out of non-interactive startup even in the single-file Node build.
// Bun hoists static imports of external packages from the lazy App module.
export const { Box, Text, render, useApp, useInput, useStdin, useStdout } = await import("ink");

// Root entrypoint for directory-style plugin registration: current opencode
// resolves configured plugin paths as directories (path/server, then
// path/index.ts) and rejects bare .ts file paths outright.
export { default } from "./src/plugin.ts"

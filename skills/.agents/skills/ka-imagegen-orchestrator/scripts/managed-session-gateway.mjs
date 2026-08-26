import path from "node:path";
import { pathToFileURL } from "node:url";

const encodedInput = String(process.argv[2] ?? "");
if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encodedInput)) {
  throw new Error("INVALID_MANAGED_SESSION_REQUEST");
}
const input = JSON.parse(Buffer.from(encodedInput, "base64").toString("utf8"));
const managedSessionsModule = String(process.argv[3] ?? "");
if (!path.isAbsolute(managedSessionsModule)) {
  throw new Error("MANAGED_SESSION_RUNTIME_UNAVAILABLE");
}
const { updateManagedImagegenSession } = await import(pathToFileURL(managedSessionsModule).href);
const result = await updateManagedImagegenSession(input);
process.stdout.write(`${JSON.stringify(result)}\n`);

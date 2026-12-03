import i18n from "../i18n";

export function errorText(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && "detail" in error) {
    const code = String(error.code);
    const key = `backendErrors.${code}`;
    const message = i18n.t(i18n.exists(key) ? key : "backendErrors.operation_failed");
    return error.detail ? `${message} (${String(error.detail)})` : message;
  }
  return error instanceof Error ? error.message : String(error);
}

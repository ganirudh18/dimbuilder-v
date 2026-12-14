/**
 * Azure Blob Storage transport using a pre-generated, container-scoped SAS URL (created
 * in the Azure Portal/CLI by whoever provisions the storage account). This deliberately
 * avoids implementing SAS-token signing (HMAC over the account key) in application code -
 * the account key never needs to leave Azure's own tooling this way.
 *
 * The stored env.blobContainerSasUrl looks like:
 *   https://<account>.blob.core.windows.net/<container>?sv=...&sig=...
 * A blob path is appended before the query string to address a specific file, e.g.
 *   https://<account>.blob.core.windows.net/<container>/push/<envId>/<timestamp>.xml?sv=...&sig=...
 */

export function buildBlobUrl(containerSasUrl: string, blobPath: string): string {
  const [base, query] = containerSasUrl.split("?");
  const trimmedBase = base.endsWith("/") ? base.slice(0, -1) : base;
  const normalizedPath = blobPath.startsWith("/") ? blobPath.slice(1) : blobPath;
  return `${trimmedBase}/${normalizedPath}${query ? `?${query}` : ""}`;
}

export async function uploadBlob(containerSasUrl: string, blobPath: string, content: string, contentType = "application/xml"): Promise<void> {
  const url = buildBlobUrl(containerSasUrl, blobPath);
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "x-ms-blob-type": "BlockBlob",
      "Content-Type": contentType
    },
    body: content,
    signal: AbortSignal.timeout(120_000)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Blob upload failed: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`);
  }
}

export async function downloadBlob(containerSasUrl: string, blobPath: string): Promise<string> {
  const url = buildBlobUrl(containerSasUrl, blobPath);
  const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Blob download failed: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`);
  }
  return response.text();
}

/** True once the blob exists (used for polling after triggering an extract sequence). */
export async function blobExists(containerSasUrl: string, blobPath: string): Promise<boolean> {
  const url = buildBlobUrl(containerSasUrl, blobPath);
  const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
  return response.ok;
}

/** Deterministic per-environment blob path so push/pull runs don't collide. */
export function buildTimestampedBlobPath(direction: "push" | "pull", environmentId: string, extension: "xml" | "json"): string {
  return `${direction}/${environmentId}/${Date.now()}.${extension}`;
}

function stageAvatarHeaders(stageId) {
  return typeof stageId === "string" && stageId.trim() ? { "X-Stage-Id": stageId.trim() } : {};
}

async function fetchJson(url, options = {}, timeoutMs = 10000, fetchImpl = fetch) {
  const { signal, ...rest } = options || {};
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) onCallerAbort();
  else signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timer = controller.signal.aborted ? null : setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, { ...rest, signal: controller.signal });
    const payload = await response.json().catch(() => null);
    controller.signal.throwIfAborted();
    if (!response.ok) {
      throw Object.assign(new Error(payload?.error || `Request failed: ${url}`), {
        code: payload?.code, status: response.status, payload
      });
    }
    return payload;
  } catch (err) {
    if (!timedOut && signal?.aborted) {
      throw Object.assign(new Error("請求已取消"), { code: "REQUEST_ABORTED" });
    }
    if (controller.signal.aborted) {
      throw Object.assign(new Error("伺服器回應逾時"), { code: "REQUEST_TIMEOUT" });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

function postJson(url, data = {}, { timeoutMs = 10000, headers = {}, signal } = {}, fetchImpl = fetch) {
  return fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify(data),
    signal
  }, timeoutMs, fetchImpl);
}

function buildPlaylistSavePayload(nextItems, state) {
  const revision = state?.videos?.revision;
  return {
    items: nextItems,
    ...(typeof revision === "string" && revision.trim() ? { expectedPlaylistRevision: revision.trim() } : {})
  };
}

async function reconcilePlaylistSaveFailure({ status, data, networkError, applyAdminState, fetchAdminState }) {
  if (networkError || (status !== 409 && data?.code !== "PLAYLIST_CHANGED")) return false;
  if (data?.state) applyAdminState(data.state, true);
  else await fetchAdminState({ forceRender: true });
  return true;
}

module.exports = { stageAvatarHeaders, fetchJson, postJson, buildPlaylistSavePayload, reconcilePlaylistSaveFailure };

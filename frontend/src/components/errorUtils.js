// Turns a failed request into a message that says what went wrong, in place
// of a fixed "Upload failed" / "Failed to start job". The backend already
// sends a cause with most errors; these helpers make sure it reaches the
// screen whatever shape it arrives in.

// What the form calls each field a validation error can name.
const FIELD_LABELS = {
  input_path: 'Input file or folder',
  output_dir: 'Output folder',
  upstream_direction: 'Upstream direction',
  distance_offset: 'Mark offset',
  export_options: 'Export options',
  platform: 'Platform configuration',
  weights_source: 'Model choice',
  confirm_rerun: 'Rerun confirmation',
  existing_results: 'Choice for existing results',
  new_folder_dir: 'New results folder',
  confirmed_output_dir: 'Results folder the choice was made about',
  filename: 'File name',
}

// Where in the request a validation error points, e.g.
// ['body', 'export_options', 0] -> "Export options".
function fieldLabel(loc) {
  if (!Array.isArray(loc)) return null
  const parts = loc.filter(part => !['body', 'query', 'path'].includes(part))
  if (parts.length === 0) return null
  const [field, ...rest] = parts
  const label = FIELD_LABELS[field] ?? String(field)
  const named = rest.filter(part => typeof part === 'string')
  return named.length > 0 ? `${label} (${named.join(' → ')})` : label
}

// The `detail` of a FastAPI error response as one line of text, or null if
// there is nothing usable in it. It is a string for errors the backend
// raises itself, a list of { loc, msg } for request validation errors, and
// occasionally an object with a message.
export function formatErrorDetail(detail) {
  if (typeof detail === 'string') return detail.trim() || null
  if (Array.isArray(detail)) {
    const lines = detail
      .map(item => {
        if (typeof item === 'string') return item
        if (!item || typeof item.msg !== 'string') return null
        const label = fieldLabel(item.loc)
        return label ? `${label}: ${item.msg}` : item.msg
      })
      .filter(Boolean)
    return lines.length > 0 ? lines.join('; ') : null
  }
  if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
    return detail.message.trim() || null
  }
  return null
}

// What an HTTP status means when the response body explains nothing, which
// is usually a response from something in front of the backend (a gateway
// or proxy) and not from the backend itself.
export function describeStatus(status, statusText) {
  const code = `HTTP ${status}${statusText ? ` ${statusText}` : ''}`
  if (status === 401 || status === 403) return `you are not signed in, or not allowed to do this (${code})`
  if (status === 404) return `the server could not find what was asked for (${code})`
  if (status === 408 || status === 504) return `the server took too long to answer (${code})`
  if (status === 413) return `the file is larger than the server accepts (${code})`
  if (status === 502 || status === 503) {
    return `the FishEye server is not responding (${code}). It may still be starting; wait a moment and try again`
  }
  if (status >= 500) return `the server reported an internal error (${code})`
  return `the server answered with ${code}`
}

// The message for a response that was not OK. `action` is what was being
// attempted, as a short clause ("Could not start the job"). `bodyText` is
// the raw response body, which may or may not be JSON.
export function describeHttpFailure(action, status, statusText, bodyText) {
  let detail = null
  try {
    detail = formatErrorDetail(JSON.parse(bodyText ?? '')?.detail)
  } catch {
    // not JSON: an HTML error page from a proxy, or an empty body
  }
  if (detail) {
    // The backend's own messages are written to stand alone. A validation
    // error is a list of fields, which needs saying what failed.
    return status === 422 ? `${action}. ${detail}` : detail
  }
  return `${action}: ${describeStatus(status, statusText)}.`
}

// Same, for a fetch() Response.
export async function describeResponseFailure(action, res) {
  let bodyText = ''
  try {
    bodyText = await res.text()
  } catch {
    // body unreadable: fall back to the status alone
  }
  return describeHttpFailure(action, res.status, res.statusText, bodyText)
}

// The message for a request that never got a response at all.
export function describeNetworkFailure(action) {
  return `${action}: could not reach the FishEye server. Check that FishEye is still running and that you are connected, then try again.`
}

// An Error carrying a message already written for the user, so a catch
// block can tell it from a network failure thrown by fetch().
export class RequestError extends Error {}

// The message for anything caught around a fetch(): ours as written,
// anything else (a TypeError from fetch, a JSON parse error) as a network
// failure.
export function describeCaughtError(action, err) {
  return err instanceof RequestError ? err.message : describeNetworkFailure(action)
}

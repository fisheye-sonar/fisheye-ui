import { describe, expect, it } from 'vitest'
import {
  RequestError,
  describeCaughtError,
  describeHttpFailure,
  describeNetworkFailure,
  describeResponseFailure,
  describeStatus,
  formatErrorDetail,
} from './errorUtils'

describe('formatErrorDetail', () => {
  it('passes a plain string through', () => {
    expect(formatErrorDetail('Input file or folder not found: /data/x.aris')).toBe(
      'Input file or folder not found: /data/x.aris'
    )
  })

  it('names the field for each validation error', () => {
    const detail = [
      { type: 'float_parsing', loc: ['body', 'distance_offset'], msg: 'Input should be a valid number' },
      { type: 'enum', loc: ['body', 'upstream_direction'], msg: "Input should be 'left' or 'right'" },
    ]
    expect(formatErrorDetail(detail)).toBe(
      "Mark offset: Input should be a valid number; Upstream direction: Input should be 'left' or 'right'"
    )
  })

  it('drops list indexes but keeps nested field names', () => {
    expect(
      formatErrorDetail([{ loc: ['body', 'export_options', 0], msg: 'Input should be a valid export type' }])
    ).toBe('Export options: Input should be a valid export type')
    expect(formatErrorDetail([{ loc: ['body', 'platform', 'model'], msg: 'Field required' }])).toBe(
      'Platform configuration (model): Field required'
    )
  })

  it('uses the field name as given when it has no label', () => {
    expect(formatErrorDetail([{ loc: ['body', 'new_field'], msg: 'Field required' }])).toBe(
      'new_field: Field required'
    )
  })

  it('reads the message from an object detail', () => {
    expect(formatErrorDetail({ message: 'Some files already have predictions.' })).toBe(
      'Some files already have predictions.'
    )
  })

  it('returns null when there is nothing usable', () => {
    expect(formatErrorDetail(undefined)).toBeNull()
    expect(formatErrorDetail('')).toBeNull()
    expect(formatErrorDetail([])).toBeNull()
    expect(formatErrorDetail({ code: 7 })).toBeNull()
  })
})

describe('describeStatus', () => {
  it('explains a file that is too large', () => {
    expect(describeStatus(413, 'Payload Too Large')).toBe(
      'the file is larger than the server accepts (HTTP 413 Payload Too Large)'
    )
  })

  it('explains a server that is not responding', () => {
    expect(describeStatus(502, 'Bad Gateway')).toMatch(/not responding \(HTTP 502 Bad Gateway\)/)
  })

  it('falls back to the status itself', () => {
    expect(describeStatus(418, '')).toBe('the server answered with HTTP 418')
  })
})

describe('describeHttpFailure', () => {
  it('shows the backend\'s own message as written', () => {
    expect(
      describeHttpFailure('Could not start the job', 400, 'Bad Request', '{"detail":"Output folder is a file, not a folder: /a/b.txt"}')
    ).toBe('Output folder is a file, not a folder: /a/b.txt')
  })

  it('says which fields failed validation instead of "Failed to start job"', () => {
    const body = JSON.stringify({
      detail: [{ loc: ['body', 'distance_offset'], msg: 'Input should be a valid number' }],
    })
    expect(describeHttpFailure('Could not start the job', 422, 'Unprocessable Entity', body)).toBe(
      'Could not start the job. Mark offset: Input should be a valid number'
    )
  })

  it('explains the status when the body is not JSON', () => {
    expect(describeHttpFailure('The upload failed', 413, 'Payload Too Large', '<html>too big</html>')).toBe(
      'The upload failed: the file is larger than the server accepts (HTTP 413 Payload Too Large).'
    )
  })

  it('explains the status when the body is empty', () => {
    expect(describeHttpFailure('Could not load results', 500, 'Internal Server Error', '')).toBe(
      'Could not load results: the server reported an internal error (HTTP 500 Internal Server Error).'
    )
  })
})

describe('describeResponseFailure', () => {
  it('reads the detail from a fetch Response', async () => {
    const res = new Response(JSON.stringify({ detail: 'Job not found' }), { status: 404 })
    expect(await describeResponseFailure('Could not load results', res)).toBe('Job not found')
  })
})

describe('describeCaughtError', () => {
  it('keeps a message that was written for the user', () => {
    expect(describeCaughtError('Could not start the job', new RequestError('Job limit reached.'))).toBe(
      'Job limit reached.'
    )
  })

  it('treats anything else as the server being unreachable', () => {
    expect(describeCaughtError('Could not start the job', new TypeError('Failed to fetch'))).toBe(
      describeNetworkFailure('Could not start the job')
    )
    expect(describeNetworkFailure('Could not start the job')).toMatch(/^Could not start the job: could not reach the FishEye server\./)
  })
})

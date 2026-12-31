// What to do when some of a job's input recordings are already finished in
// the results folder. The server answers the first attempt with 409 and
// what it found (see _prepare_job in fisheye_ui/routes/jobs.py); the dialog
// in ExistingResultsDialog.jsx asks the user and the job is sent again with
// their choice. The wording lives here so it can be tested.

export const PROCESS_REMAINING = 'process_remaining'
export const NEW_FOLDER = 'new_folder'
export const OVERWRITE = 'overwrite'

const KNOWN_CHOICES = [PROCESS_REMAINING, NEW_FOLDER, OVERWRITE]

// What the user types to confirm an overwrite.
export const OVERWRITE_WORD = 'overwrite'

function asCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

// The server's 409 detail, with anything missing filled in so the dialog
// never has to check.
export function readExistingResults(detail) {
  const finished = asCount(detail?.finished)
  const remaining = asCount(detail?.remaining)
  const offered = Array.isArray(detail?.choices)
    ? detail.choices.filter(choice => KNOWN_CHOICES.includes(choice))
    : []
  // A new folder is the one choice that can never do harm.
  const choices = offered.length > 0 ? offered : [NEW_FOLDER]
  return {
    existingOutputDir: detail?.existing_output_dir ?? '',
    suggestedOutputDir: detail?.suggested_output_dir ?? '',
    finished,
    remaining,
    total: finished + remaining,
    choices,
    defaultChoice: choices.includes(detail?.default_choice) ? detail.default_choice : choices[0],
    // The settings this job would mix with others in the folder: for
    // Process remaining, which leaves every finished recording as it is,
    // and for Overwrite, which counts this job's own again and so leaves
    // only the others. An older server sends none for an overwrite.
    settingsDifferences: Array.isArray(detail?.settings_differences) ? detail.settings_differences : [],
    overwriteSettingsDifferences: Array.isArray(detail?.overwrite_settings_differences)
      ? detail.overwrite_settings_differences
      : [],
    // Every finished recording in the folder (not only this job's), how
    // many of them have no counts on record, and how many of those this
    // job would process again if it overwrote.
    folderCounts: {
      finished: asCount(detail?.folder_counts?.finished),
      unknown: asCount(detail?.folder_counts?.unknown),
      unknownInInput: asCount(detail?.folder_counts?.unknown_in_input),
    },
    // Echotastic files FishEye will leave where they are, and why.
    protectedEchotastic: {
      count: asCount(detail?.protected_echotastic?.count),
      reasons: Array.isArray(detail?.protected_echotastic?.reasons)
        ? detail.protected_echotastic.reasons.filter(reason => typeof reason === 'string' && reason)
        : [],
    },
  }
}

// The request to send once the user has answered the dialog: the one the
// dialog was shown for, exactly as it was sent, with the answer added. Not
// the form as it stands now: the form can be changed while the first
// request is still being answered, and the answer is about the folder the
// dialog described. The server is told which folder that was, and asks
// again if the job would write anywhere else.
export function confirmedRequest(request, found, choice) {
  return {
    ...request,
    existing_results: choice,
    ...(found?.existingOutputDir && { confirmed_output_dir: found.existingOutputDir }),
    // The new folder the dialog showed, so the job writes to that one and
    // not to one named for the moment the choice was confirmed.
    ...(choice === NEW_FOLDER && found?.suggestedOutputDir && {
      new_folder_dir: found.suggestedOutputDir,
    }),
  }
}

export function countRecordings(count) {
  return count === 1 ? '1 recording' : `${count.toLocaleString()} recordings`
}

// The dialog's title. Like everything the dialog says, it speaks of
// recordings that are "finished", not of results that "exist": FishEye goes
// by its record of what it has counted, so a recording is still finished
// if its files have been moved or deleted since (see finishedNote).
export function dialogTitle({ total }) {
  return total === 1 ? 'Recording already finished' : 'Recordings already finished'
}

// The line under the dialog's title: how much of the input is done.
export function describeFinished({ finished, remaining, total }) {
  if (total === 1) return 'This recording is already finished in this folder.'
  if (remaining === 0) return `All ${countRecordings(total)} are already finished in this folder.`
  return `${finished.toLocaleString()} of ${countRecordings(total)} ${finished === 1 ? 'is' : 'are'} already finished in this folder. ${remaining.toLocaleString()} ${remaining === 1 ? 'remains' : 'remain'}.`
}

// What to do about a finished recording whose result files are no longer
// in the folder. Always shown: the folder is not searched for each file
// just to decide whether to say it.
export function finishedNote(found) {
  const skipped = found?.choices?.includes(PROCESS_REMAINING)
    ? ', and Process remaining files skips it'
    : ''
  return (
    `A recording stays finished even if its result files have since been moved or deleted${skipped}. ` +
    'To make its files again, choose Overwrite or Save to a new folder.'
  )
}

function everyRecording(total) {
  if (total === 1) return 'the recording'
  if (total === 2) return 'both recordings'
  return `all ${countRecordings(total)}`
}

// The choices to offer, in order: { value, label, description }.
export function choiceOptions(found) {
  const { finished, remaining, total } = found
  const one = finished === 1
  const all = {
    [PROCESS_REMAINING]: {
      label: 'Process remaining files',
      description:
        `Process the ${countRecordings(remaining)} not yet finished, into this folder. ` +
        `The ${one ? 'finished recording is' : `${finished.toLocaleString()} finished recordings are`} left as ${one ? 'it is' : 'they are'} ` +
        `and will not get any export types ${one ? 'it lacks' : 'they lack'}.`,
    },
    [NEW_FOLDER]: {
      label: 'Save to a new folder',
      description: `Process ${everyRecording(total)} again, into a new folder. Nothing in this folder is touched.`,
    },
    [OVERWRITE]: {
      label: 'Overwrite',
      description:
        `Process ${everyRecording(total)} again, in this folder. ` +
        'The old results are moved to a "replaced" subfolder, not deleted.',
    },
  }
  return found.choices.map(value => ({ value, ...all[value] }))
}

// The settings a results folder should not mix without the user knowing,
// in the order the warning gives them. Direction comes first: it is the
// one that changes what a count means. Each has its name, and what mixing
// two values of it does to the folder.
const COMPARED_SETTINGS = ['upstream_direction', 'model', 'distance_offset']

const SETTING_WORDS = {
  upstream_direction: {
    label: 'Upstream direction',
    effect: 'The folder total will combine counts made with both directions.',
  },
  model: {
    label: 'Model',
    effect: 'The folder total will combine counts made by different models.',
  },
  // Named as on the form. It moves the marks and leaves the counts alone.
  distance_offset: {
    label: 'Mark offset',
    effect: 'Fish markers may appear at different distances from the detected fish.',
  },
}

function settingValue(setting, value) {
  return setting === 'distance_offset' ? `${value} m` : String(value)
}

function listed(values) {
  if (values.length < 3) return values.join(' and ')
  return `${values.slice(0, -1).join(', ')} and ${values[values.length - 1]}`
}

// A number as the record file writes one, or null. Stricter than Number(),
// which takes an empty string for 0.
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i

function asNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !NUMBER.test(value.trim())) return null
  return Number(value)
}

// Whether a value on record and this job's are the same setting. An offset
// is compared as a number, since the record may say 0 where the form says
// 0.0.
//
// This is _same_setting in fisheye_ui/output_paths.py written a second
// time. The server compares when Start is pressed. The form compares here
// as its settings are edited, so that the folder is not read again for
// each change. tests/fixtures/settings_comparison.json holds the cases
// both are tested against.
export function isSameSetting(setting, earlier, current) {
  if (setting === 'distance_offset') {
    const before = asNumber(earlier)
    const now = asNumber(current)
    if (before !== null && now !== null) return Math.abs(before - now) < 1e-9
  }
  return String(earlier) === String(current)
}

// The settings on record for a folder's finished recordings, as the folder
// check gives them: each distinct value, by setting. Anything missing reads
// as nothing known, which warns about nothing. An older server sends none.
export function readKnownSettings(known) {
  return Object.fromEntries(COMPARED_SETTINGS.map(setting => {
    const values = Array.isArray(known?.[setting]) ? known[setting] : []
    return [setting, [...new Set(values.filter(value => typeof value === 'string' && value.trim() !== ''))]]
  }))
}

// The settings on record that differ from this job's: one { setting, new,
// earlier } each, as the server's settings_differences gives them. A
// setting this job has no value for yet is not compared.
export function settingsDifferences(known, current) {
  const differences = []
  for (const setting of COMPARED_SETTINGS) {
    const now = current?.[setting]
    if (now === null || now === undefined) continue
    const earlier = (known?.[setting] ?? []).filter(value => !isSameSetting(setting, value, now))
    if (earlier.length > 0) differences.push({ setting, new: now, earlier })
  }
  return differences
}

// A path without the whitespace or quotes around it. Windows' "Copy as
// path" wraps a path in double quotes, and a partial paste can leave one
// behind, so they are taken off even when unpaired.
//
// This is unquote_path in fisheye_ui/validation.py written a second time:
// the server reads every path of a job this way, so the form has to as
// well to know a pasted weights file by the same name. Both are tested
// against quoted_paths in tests/fixtures/settings_comparison.json.
export function unquotePath(path) {
  return String(path ?? '').replace(/^[ \t\r\n"']+|[ \t\r\n"']+$/g, '')
}

// The last part of a path, whichever way its slashes lean: the form does
// not know which system the server is on.
export function weightsFileName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

// This job's settings as the form has them now, named and written as the
// results folder's record keeps them (see _settings_to_compare in
// fisheye_ui/routes/jobs.py). Null for one there is nothing to compare for
// yet.
export function formSettings({ customWeightsPath, modelWeights, upstreamDirection, distanceOffset }) {
  // As the job is sent (buildRequest in SubmitForm.jsx) and then read by
  // the server: a custom weights file, if one is given, in place of the
  // model chosen from the list, without any quotes it was pasted with.
  const weights = unquotePath(String(customWeightsPath ?? '').trim()) || modelWeights
  return {
    upstream_direction: upstreamDirection || null,
    // The record keeps the weights file's name, not its path.
    model: weightsFileName(weights) || null,
    // Not a number while the field is empty or half typed. Start says so
    // if it still is not one then.
    distance_offset: Number.isFinite(distanceOffset) ? distanceOffset : null,
  }
}

// The differences that matter for the choice being looked at: the settings
// of the recordings this job would leave as they are. A new folder mixes
// nothing.
export function settingsDifferencesFor(choice, found) {
  if (choice === PROCESS_REMAINING) return found?.settingsDifferences ?? []
  if (choice === OVERWRITE) return found?.overwriteSettingsDifferences ?? []
  return []
}

// The settings warning: one { setting, title, text } per setting that the
// recordings this job leaves unchanged were counted with differently, in
// the order of COMPARED_SETTINGS. Empty when nothing differs, or nothing
// is known. The wording fits the form and both choices in the dialog.
export function settingsDifferenceLines(differences) {
  const known = (differences ?? []).filter(difference =>
    SETTING_WORDS[difference?.setting] && Array.isArray(difference.earlier) && difference.earlier.length > 0
  )
  return COMPARED_SETTINGS
    .flatMap(setting => known.filter(difference => difference.setting === setting))
    .map(({ setting, new: now, earlier }) => ({
      setting,
      title: `${SETTING_WORDS[setting].label} differs.`,
      text:
        `This job uses ${settingValue(setting, now)}. ` +
        `Recordings this job leaves unchanged use ${listed(earlier.map(value => settingValue(setting, value)))}. ` +
        SETTING_WORDS[setting].effect,
    }))
}

// How the folder's totals stand when some finished recordings have no
// counts on record, for the choice being looked at. Empty when every count
// is known, and for a new folder, whose totals are its own.
export function unknownCountsLines(choice, found) {
  const { finished, unknown, unknownInInput } = found?.folderCounts ?? {}
  if (!unknown || choice === NEW_FOLDER) return []
  const lines = [
    `${countRecordings(finished)} in this folder ${finished === 1 ? 'is' : 'are'} finished. ` +
      `Counts are unavailable for ${unknown.toLocaleString()} of them. ` +
      `${unknown === 1 ? 'This 1 is' : `These ${unknown.toLocaleString()} are`} excluded from the folder totals.`,
  ]
  if (choice === OVERWRITE && unknownInInput > 0) {
    lines.push(
      unknownInInput === unknown
        ? `This job processes ${unknown === 1 ? 'it' : 'them'} again. Each one that is replaced successfully gets new counts.`
        : `This job processes ${unknownInInput.toLocaleString()} of them again. Each one that is replaced successfully gets new counts.`
    )
  }
  return lines
}

// Asks what the results folder already holds, before Start is pressed.
// Null if it cannot be asked: the check is a courtesy, and Start reports
// anything that is wrong.
export async function loadFolderCheck(inputPath, outputDir, fetchFn = fetch) {
  if (!inputPath) return null
  const query = new URLSearchParams({ input_path: inputPath })
  if (outputDir) query.set('output_dir', outputDir)
  try {
    const res = await fetchFn(`/jobs/folder-check?${query}`)
    if (!res.ok) return null
    const check = await res.json()
    return {
      finished: asCount(check?.finished),
      unknown: asCount(check?.unknown),
      unknownInInput: asCount(check?.unknown_in_input),
      inputFinished: asCount(check?.input_finished),
      knownSettings: readKnownSettings(check?.known_settings),
    }
  } catch {
    return null
  }
}

// The warning about counts that are not known, for the form itself: shown
// when Start would open no dialog to give it (no input recording is
// finished) and the folder holds finished recordings with no counts.
export function inlineUnknownCountsWarning(check) {
  if (!check || check.inputFinished > 0 || !check.unknown) return null
  return unknownCountsLines(PROCESS_REMAINING, { folderCounts: check })[0]
}

// The settings warning for the form itself, as differences to pass to
// settingsDifferenceLines. Like the warning above, only when Start would
// open no dialog to give it: no input recording is finished, so every
// finished recording in the folder is one this job leaves as it is.
// `current` is formSettings() of the form, so the warning follows the
// settings as they are edited without the folder being read again.
export function inlineSettingsDifferences(check, current) {
  if (!check || check.inputFinished > 0) return []
  return settingsDifferences(check.knownSettings, current)
}

// Says how many Echotastic files an overwrite will leave alone and why,
// or null when there are none.
export function protectedEchotasticLine(found) {
  const { count, reasons } = found?.protectedEchotastic ?? {}
  if (!count) return null
  const one = count === 1
  // The engine words each reason about one file: "it has been changed...".
  const why = (reasons ?? []).length > 0 ? ` (${reasons.join('; ')})` : ''
  return (
    `${one ? '1 Echotastic file' : `${count.toLocaleString()} Echotastic files`} will be kept where ${one ? 'it is' : 'they are'}, ` +
    `not moved or replaced, because ${one ? 'it' : 'they'} may hold an analyst's marks${why}. ` +
    `No new Echotastic file is written for ${one ? 'that recording' : 'those recordings'}.`
  )
}

// What the overwrite popup says before it asks for the word.
export function overwriteLines(found) {
  const { finished, remaining } = found
  const lines = [
    `${countRecordings(finished)} in this folder ${finished === 1 ? 'is' : 'are'} already finished and will be processed again.`,
    'The old results are moved to a subfolder named "replaced" followed by the date and time, as each new result is written. Nothing is deleted.',
    'Every earlier export of a recording is moved, including the kinds not ticked for this job. The folder is left with only what this job writes.',
  ]
  if (remaining > 0) {
    lines.splice(1, 0, `The ${countRecordings(remaining)} not yet finished will be processed too.`)
  }
  const echotastic = protectedEchotasticLine(found)
  if (echotastic) lines.push(echotastic)
  return lines
}

export function isOverwriteConfirmed(typed) {
  return String(typed ?? '').trim().toLowerCase() === OVERWRITE_WORD
}

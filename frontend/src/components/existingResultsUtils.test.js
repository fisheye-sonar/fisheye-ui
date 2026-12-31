import { describe, expect, it } from 'vitest'
import {
  choiceOptions,
  confirmedRequest,
  describeFinished,
  dialogTitle,
  finishedNote,
  inlineUnknownCountsWarning,
  isOverwriteConfirmed,
  loadFolderCheck,
  NEW_FOLDER,
  OVERWRITE,
  overwriteLines,
  PROCESS_REMAINING,
  protectedEchotasticLine,
  readExistingResults,
  settingsDifferenceLines,
  showsSettingsWarning,
  unknownCountsLines,
} from './existingResultsUtils'

const DETAIL = {
  message: 'Some recordings are already finished in this folder.',
  existing_output_dir: '/data/results',
  suggested_output_dir: '/data/results/20261227_090000',
  finished: 2,
  remaining: 3,
  choices: ['process_remaining', 'new_folder', 'overwrite'],
  default_choice: 'process_remaining',
  settings_differences: [],
}

describe('readExistingResults', () => {
  it('reads what the server found', () => {
    expect(readExistingResults(DETAIL)).toEqual({
      existingOutputDir: '/data/results',
      suggestedOutputDir: '/data/results/20261227_090000',
      finished: 2,
      remaining: 3,
      total: 5,
      choices: ['process_remaining', 'new_folder', 'overwrite'],
      defaultChoice: 'process_remaining',
      settingsDifferences: [],
      folderCounts: { finished: 0, unknown: 0, unknownInInput: 0 },
      protectedEchotastic: { count: 0, reasons: [] },
    })
  })

  it('reads the folder\'s unknown counts and the Echotastic files to be kept', () => {
    const found = readExistingResults({
      ...DETAIL,
      folder_counts: { finished: 125, unknown: 12, unknown_in_input: 5 },
      protected_echotastic: { count: 2, reasons: ['it has been changed since FishEye wrote it', '', 7] },
    })
    expect(found.folderCounts).toEqual({ finished: 125, unknown: 12, unknownInInput: 5 })
    expect(found.protectedEchotastic).toEqual({ count: 2, reasons: ['it has been changed since FishEye wrote it'] })
  })

  it('offers only a new folder when the server names no choices', () => {
    const found = readExistingResults({ existing_output_dir: '/data/results', suggested_output_dir: '/data/results/new' })
    expect(found.choices).toEqual([NEW_FOLDER])
    expect(found.defaultChoice).toBe(NEW_FOLDER)
    expect(found.total).toBe(0)
  })

  it('drops a choice it does not know and a default that is not offered', () => {
    const found = readExistingResults({ ...DETAIL, choices: ['delete', 'new_folder', 'overwrite'], default_choice: 'process_remaining' })
    expect(found.choices).toEqual([NEW_FOLDER, OVERWRITE])
    expect(found.defaultChoice).toBe(NEW_FOLDER)
  })
})

describe('describeFinished', () => {
  it('says how many are finished and how many remain', () => {
    expect(describeFinished({ finished: 2, remaining: 3, total: 5 })).toBe(
      '2 of 5 recordings are already finished in this folder. 3 remain.'
    )
    expect(describeFinished({ finished: 1, remaining: 1, total: 2 })).toBe(
      '1 of 2 recordings is already finished in this folder. 1 remains.'
    )
  })

  it('says when every recording is finished', () => {
    expect(describeFinished({ finished: 1200, remaining: 0, total: 1200 })).toBe(
      `All ${(1200).toLocaleString()} recordings are already finished in this folder.`
    )
    expect(describeFinished({ finished: 1, remaining: 0, total: 1 })).toBe(
      'This recording is already finished in this folder.'
    )
  })
})

describe('finishedNote', () => {
  it('says a finished recording stays finished without its files, and how to make them again', () => {
    expect(finishedNote(readExistingResults(DETAIL))).toBe(
      'A recording stays finished even if its result files have since been moved or deleted, and Process remaining files skips it. ' +
        'To make its files again, choose Overwrite or Save to a new folder.'
    )
  })

  it('does not mention process remaining when it is not offered', () => {
    const found = readExistingResults({ ...DETAIL, finished: 5, remaining: 0, choices: ['new_folder', 'overwrite'], default_choice: 'new_folder' })
    expect(finishedNote(found)).toBe(
      'A recording stays finished even if its result files have since been moved or deleted. ' +
        'To make its files again, choose Overwrite or Save to a new folder.'
    )
  })

  it('never says the files are there', () => {
    const found = readExistingResults(DETAIL)
    const shown = [dialogTitle(found), describeFinished(found), finishedNote(found), ...choiceOptions(found).map(option => option.description)].join(' ')
    expect(shown).not.toMatch(/ha(s|ve) results|without results|results? (already )?exists?/i)
  })

  it('titles the dialog by the recordings, one or many', () => {
    expect(dialogTitle({ total: 1 })).toBe('Recording already finished')
    expect(dialogTitle({ total: 5 })).toBe('Recordings already finished')
  })
})

describe('choiceOptions', () => {
  it('offers the three choices in the server\'s order', () => {
    const options = choiceOptions(readExistingResults(DETAIL))
    expect(options.map(option => option.value)).toEqual([PROCESS_REMAINING, NEW_FOLDER, OVERWRITE])
    expect(options.map(option => option.label)).toEqual(['Process remaining files', 'Save to a new folder', 'Overwrite'])
  })

  it('says finished recordings are left alone and get no new export types', () => {
    const [remaining] = choiceOptions(readExistingResults(DETAIL))
    expect(remaining.description).toBe(
      'Process the 3 recordings not yet finished, into this folder. The 2 finished recordings are left as they are and will not get any export types they lack.'
    )
    const [one] = choiceOptions(readExistingResults({ ...DETAIL, finished: 1, remaining: 1 }))
    expect(one.description).toBe(
      'Process the 1 recording not yet finished, into this folder. The finished recording is left as it is and will not get any export types it lacks.'
    )
  })

  it('says a new folder touches nothing and an overwrite deletes nothing', () => {
    const [, newFolder, overwrite] = choiceOptions(readExistingResults(DETAIL))
    expect(newFolder.description).toBe(
      'Process all 5 recordings again, into a new folder. Nothing in this folder is touched.'
    )
    expect(overwrite.description).toBe(
      'Process all 5 recordings again, in this folder. The old results are moved to a "replaced" subfolder, not deleted.'
    )
  })

  it('leaves out process remaining when nothing remains', () => {
    const found = readExistingResults({ ...DETAIL, finished: 1, remaining: 0, choices: ['new_folder', 'overwrite'], default_choice: 'new_folder' })
    const options = choiceOptions(found)
    expect(options.map(option => option.value)).toEqual([NEW_FOLDER, OVERWRITE])
    expect(options[0].description).toBe(
      'Process the recording again, into a new folder. Nothing in this folder is touched.'
    )
  })
})

describe('the settings warning', () => {
  const DIFFERENCES = [
    { setting: 'model', new: 'other.pt', earlier: ['model.pt', 'older.pt'] },
    { setting: 'upstream_direction', new: 'right', earlier: ['left'] },
    { setting: 'distance_offset', new: 1.5, earlier: ['0.0'] },
  ]

  it('names each setting with this job\'s value and the earlier ones', () => {
    expect(settingsDifferenceLines(DIFFERENCES)).toEqual([
      'Model: other.pt for this job, model.pt and older.pt for the finished recordings.',
      'Upstream direction: right for this job, left for the finished recordings.',
      'Distance offset: 1.5 m for this job, 0.0 m for the finished recordings.',
    ])
  })

  it('ignores a setting it does not know', () => {
    expect(settingsDifferenceLines([{ setting: 'colour', new: 'red', earlier: ['blue'] }])).toEqual([])
    expect(settingsDifferenceLines(undefined)).toEqual([])
  })

  it('is shown only for process remaining, which is what mixes two runs', () => {
    expect(showsSettingsWarning(PROCESS_REMAINING, DIFFERENCES)).toBe(true)
    expect(showsSettingsWarning(NEW_FOLDER, DIFFERENCES)).toBe(false)
    expect(showsSettingsWarning(OVERWRITE, DIFFERENCES)).toBe(false)
    expect(showsSettingsWarning(PROCESS_REMAINING, [])).toBe(false)
  })
})

describe('the overwrite popup', () => {
  it('says how many recordings are redone and that nothing is deleted', () => {
    expect(overwriteLines({ finished: 2, remaining: 0 })).toEqual([
      '2 recordings in this folder are already finished and will be processed again.',
      'The old results are moved to a subfolder named "replaced" followed by the date and time, as each new result is written. Nothing is deleted.',
      'Every earlier export of a recording is moved, including the kinds not ticked for this job. The folder is left with only what this job writes.',
    ])
  })

  it('mentions the recordings that have no results yet', () => {
    expect(overwriteLines({ finished: 1, remaining: 3 })).toEqual([
      '1 recording in this folder is already finished and will be processed again.',
      'The 3 recordings not yet finished will be processed too.',
      'The old results are moved to a subfolder named "replaced" followed by the date and time, as each new result is written. Nothing is deleted.',
      'Every earlier export of a recording is moved, including the kinds not ticked for this job. The folder is left with only what this job writes.',
    ])
  })

  it('is confirmed by the word, in any case, with spaces around it ignored', () => {
    expect(isOverwriteConfirmed('overwrite')).toBe(true)
    expect(isOverwriteConfirmed('  Overwrite ')).toBe(true)
    expect(isOverwriteConfirmed('OVERWRITE')).toBe(true)
    expect(isOverwriteConfirmed('overwrit')).toBe(false)
    expect(isOverwriteConfirmed('over write')).toBe(false)
    expect(isOverwriteConfirmed('')).toBe(false)
    expect(isOverwriteConfirmed(undefined)).toBe(false)
  })
})

describe('the request sent with the answer', () => {
  const found = readExistingResults(DETAIL)
  // As it was sent the first time, for the folder the dialog went on to describe.
  const request = { input_path: '/data/recordings', output_dir: '/data/results', export_options: ['fc'] }

  it('is the request the dialog was shown for, with the choice and the folder it was made about', () => {
    expect(confirmedRequest(request, found, OVERWRITE)).toEqual({
      input_path: '/data/recordings',
      output_dir: '/data/results',
      export_options: ['fc'],
      existing_results: 'overwrite',
      confirmed_output_dir: '/data/results',
    })
  })

  it('names the new folder the dialog showed, for that choice alone', () => {
    expect(confirmedRequest(request, found, NEW_FOLDER).new_folder_dir).toBe('/data/results/20261227_090000')
    expect(confirmedRequest(request, found, PROCESS_REMAINING)).not.toHaveProperty('new_folder_dir')
  })

  it('does not change the request it was given', () => {
    confirmedRequest(request, found, OVERWRITE)
    expect(request).toEqual({ input_path: '/data/recordings', output_dir: '/data/results', export_options: ['fc'] })
  })

  it('leaves out what the server did not say', () => {
    const body = confirmedRequest(request, readExistingResults({}), NEW_FOLDER)
    expect(body).not.toHaveProperty('confirmed_output_dir')
    expect(body).not.toHaveProperty('new_folder_dir')
  })
})

describe('the warning about counts that are not known', () => {
  const found = unknown => ({ folderCounts: unknown })

  it('says how many finished recordings the folder totals leave out', () => {
    expect(unknownCountsLines(PROCESS_REMAINING, found({ finished: 125, unknown: 12, unknownInInput: 0 }))).toEqual([
      '125 recordings in this folder are finished. Counts are unavailable for 12 of them. These 12 are excluded from the folder totals.',
    ])
    expect(unknownCountsLines(PROCESS_REMAINING, found({ finished: 1, unknown: 1, unknownInInput: 1 }))).toEqual([
      '1 recording in this folder is finished. Counts are unavailable for 1 of them. This 1 is excluded from the folder totals.',
    ])
  })

  it('adds for an overwrite that replacements supply new counts', () => {
    expect(unknownCountsLines(OVERWRITE, found({ finished: 125, unknown: 12, unknownInInput: 5 }))[1]).toBe(
      'This job processes 5 of them again. Each one that is replaced successfully gets new counts.'
    )
    expect(unknownCountsLines(OVERWRITE, found({ finished: 125, unknown: 12, unknownInInput: 12 }))[1]).toBe(
      'This job processes them again. Each one that is replaced successfully gets new counts.'
    )
    expect(unknownCountsLines(OVERWRITE, found({ finished: 3, unknown: 1, unknownInInput: 1 }))[1]).toBe(
      'This job processes it again. Each one that is replaced successfully gets new counts.'
    )
    // None of them is this job's to redo: only the first line.
    expect(unknownCountsLines(OVERWRITE, found({ finished: 125, unknown: 12, unknownInInput: 0 }))).toHaveLength(1)
  })

  it('says nothing for a new folder, or when every count is known', () => {
    expect(unknownCountsLines(NEW_FOLDER, found({ finished: 125, unknown: 12, unknownInInput: 5 }))).toEqual([])
    expect(unknownCountsLines(PROCESS_REMAINING, found({ finished: 125, unknown: 0, unknownInInput: 0 }))).toEqual([])
    expect(unknownCountsLines(PROCESS_REMAINING, {})).toEqual([])
  })
})

describe('the Echotastic files an overwrite keeps', () => {
  it('says how many and why', () => {
    expect(protectedEchotasticLine({
      protectedEchotastic: { count: 1, reasons: ['it has been changed since FishEye wrote it'] },
    })).toBe(
      "1 Echotastic file will be kept where it is, not moved or replaced, because it may hold an analyst's marks " +
      '(it has been changed since FishEye wrote it). No new Echotastic file is written for that recording.'
    )
    expect(protectedEchotasticLine({
      protectedEchotastic: {
        count: 3,
        reasons: ['it has been changed since FishEye wrote it', 'it is not on record as written by FishEye'],
      },
    })).toBe(
      "3 Echotastic files will be kept where they are, not moved or replaced, because they may hold an analyst's marks " +
      '(it has been changed since FishEye wrote it; it is not on record as written by FishEye). ' +
      'No new Echotastic file is written for those recordings.'
    )
  })

  it('says nothing when there are none', () => {
    expect(protectedEchotasticLine({ protectedEchotastic: { count: 0, reasons: [] } })).toBeNull()
    expect(protectedEchotasticLine({})).toBeNull()
  })

  it('is the last line of the overwrite popup', () => {
    const lines = overwriteLines({
      finished: 2,
      remaining: 0,
      protectedEchotastic: { count: 1, reasons: [] },
    })
    expect(lines).toHaveLength(4)
    expect(lines[3]).toMatch(/^1 Echotastic file will be kept where it is/)
  })
})

describe('the check of the results folder before Start', () => {
  const answer = body => ({ ok: true, json: async () => body })

  it('asks about the input and the results folder', async () => {
    const asked = []
    const check = await loadFolderCheck('/data/in put', '/data/results', async url => {
      asked.push(url)
      return answer({ finished: 125, unknown: 12, unknown_in_input: 0, input_finished: 0 })
    })
    expect(asked).toEqual(['/jobs/folder-check?input_path=%2Fdata%2Fin+put&output_dir=%2Fdata%2Fresults'])
    expect(check).toEqual({ finished: 125, unknown: 12, unknownInInput: 0, inputFinished: 0 })
  })

  it('leaves out a results folder that was not chosen', async () => {
    const asked = []
    await loadFolderCheck('/data/in', '', async url => {
      asked.push(url)
      return answer({})
    })
    expect(asked).toEqual(['/jobs/folder-check?input_path=%2Fdata%2Fin'])
  })

  it('is nothing when it cannot be asked', async () => {
    expect(await loadFolderCheck('', '/data/results', async () => answer({}))).toBeNull()
    expect(await loadFolderCheck('/data/in', '', async () => ({ ok: false }))).toBeNull()
    expect(await loadFolderCheck('/data/in', '', async () => {
      throw new TypeError('Failed to fetch')
    })).toBeNull()
  })

  it('warns on the form only when Start would open no dialog', () => {
    expect(inlineUnknownCountsWarning({ finished: 125, unknown: 12, unknownInInput: 0, inputFinished: 0 })).toBe(
      '125 recordings in this folder are finished. Counts are unavailable for 12 of them. These 12 are excluded from the folder totals.'
    )
    // The dialog gives the warning itself.
    expect(inlineUnknownCountsWarning({ finished: 125, unknown: 12, unknownInInput: 3, inputFinished: 3 })).toBeNull()
    expect(inlineUnknownCountsWarning({ finished: 125, unknown: 0, unknownInInput: 0, inputFinished: 0 })).toBeNull()
    expect(inlineUnknownCountsWarning(null)).toBeNull()
  })
})

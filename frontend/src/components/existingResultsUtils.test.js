import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  choiceOptions,
  confirmedRequest,
  describeFinished,
  dialogTitle,
  finishedNote,
  formSettings,
  inlineSettingsDifferences,
  inlineUnknownCountsWarning,
  isOverwriteConfirmed,
  isSameSetting,
  loadFolderCheck,
  NEW_FOLDER,
  OVERWRITE,
  overwriteLines,
  PROCESS_REMAINING,
  protectedEchotasticLine,
  readExistingResults,
  readKnownSettings,
  settingsDifferenceLines,
  settingsDifferences,
  settingsDifferencesFor,
  unknownCountsLines,
  unquotePath,
  weightsFileName,
} from './existingResultsUtils'

// The cases the server's own comparison is tested against too (see the
// file): the two are one rule written twice.
const SETTINGS_CASES = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/settings_comparison.json', import.meta.url), 'utf8')
)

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
      overwriteSettingsDifferences: [],
      folderCounts: { finished: 0, unknown: 0, unknownInInput: 0 },
      protectedEchotastic: { count: 0, reasons: [] },
    })
  })

  it('reads the settings that differ for each choice that keeps the folder', () => {
    const direction = { setting: 'upstream_direction', new: 'right', earlier: ['left'] }
    const model = { setting: 'model', new: 'other.pt', earlier: ['model.pt'] }
    const found = readExistingResults({
      ...DETAIL,
      settings_differences: [model, direction],
      overwrite_settings_differences: [model],
    })
    expect(found.settingsDifferences).toEqual([model, direction])
    expect(found.overwriteSettingsDifferences).toEqual([model])
    // An older server names none for an overwrite.
    expect(readExistingResults({ ...DETAIL, settings_differences: [model] }).overwriteSettingsDifferences).toEqual([])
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

  it('names each setting with this job\'s value and the others, direction first', () => {
    expect(settingsDifferenceLines(DIFFERENCES)).toEqual([
      {
        setting: 'upstream_direction',
        title: 'Upstream direction differs.',
        text:
          'This job uses right. Recordings this job leaves unchanged use left. ' +
          'The folder total will combine counts made with both directions.',
      },
      {
        setting: 'model',
        title: 'Model differs.',
        text:
          'This job uses other.pt. Recordings this job leaves unchanged use model.pt and older.pt. ' +
          'The folder total will combine counts made by different models.',
      },
      {
        setting: 'distance_offset',
        // The name the form gives the field.
        title: 'Mark offset differs.',
        text:
          'This job uses 1.5 m. Recordings this job leaves unchanged use 0.0 m. ' +
          'Fish markers may appear at different distances from the detected fish.',
      },
    ])
  })

  it('lists more than two earlier values with commas', () => {
    const [line] = settingsDifferenceLines([{ setting: 'model', new: 'd.pt', earlier: ['a.pt', 'b.pt', 'c.pt'] }])
    expect(line.text).toContain('use a.pt, b.pt and c.pt.')
  })

  it('never speaks of one choice, since the form and both choices in the dialog use it', () => {
    const words = settingsDifferenceLines(DIFFERENCES).map(line => `${line.title} ${line.text}`).join(' ')
    expect(words).not.toMatch(/remaining|overwrit|finished/i)
  })

  it('ignores a setting it does not know, and one with nothing that differs', () => {
    expect(settingsDifferenceLines([{ setting: 'colour', new: 'red', earlier: ['blue'] }])).toEqual([])
    expect(settingsDifferenceLines([{ setting: 'model', new: 'a.pt', earlier: [] }])).toEqual([])
    expect(settingsDifferenceLines([{ setting: 'model', new: 'a.pt' }])).toEqual([])
    expect(settingsDifferenceLines(undefined)).toEqual([])
  })

  describe('in the dialog', () => {
    const direction = { setting: 'upstream_direction', new: 'right', earlier: ['left'] }
    const model = { setting: 'model', new: 'other.pt', earlier: ['model.pt'] }
    // The direction differs only for a recording this job would overwrite.
    const found = { settingsDifferences: [model, direction], overwriteSettingsDifferences: [model] }

    it('is about every finished recording for process remaining', () => {
      expect(settingsDifferencesFor(PROCESS_REMAINING, found)).toEqual([model, direction])
    })

    it('is about the recordings outside the job for an overwrite', () => {
      expect(settingsDifferencesFor(OVERWRITE, found)).toEqual([model])
    })

    it('is not given for a new folder, which mixes nothing', () => {
      expect(settingsDifferencesFor(NEW_FOLDER, found)).toEqual([])
    })

    it('changes with the choice, back and forth', () => {
      const titles = choice => settingsDifferenceLines(settingsDifferencesFor(choice, found)).map(line => line.title)
      expect(titles(PROCESS_REMAINING)).toEqual(['Upstream direction differs.', 'Model differs.'])
      expect(titles(OVERWRITE)).toEqual(['Model differs.'])
      expect(titles(NEW_FOLDER)).toEqual([])
      expect(titles(PROCESS_REMAINING)).toEqual(['Upstream direction differs.', 'Model differs.'])
    })

    it('is nothing when the server named no differences', () => {
      expect(settingsDifferencesFor(PROCESS_REMAINING, { settingsDifferences: [] })).toEqual([])
      expect(settingsDifferencesFor(OVERWRITE, { settingsDifferences: [model] })).toEqual([])
      expect(settingsDifferencesFor(OVERWRITE, undefined)).toEqual([])
    })
  })
})

describe('comparing the form\'s settings with those on record', () => {
  // What the folder check would say of the recordings: every value it was
  // given for each setting, unknown and repeated ones included, to show
  // that neither is needed from the server.
  const onRecord = retained => readKnownSettings(Object.fromEntries(
    ['upstream_direction', 'model', 'distance_offset'].map(setting => [
      setting,
      retained.map(row => row[setting] ?? ''),
    ])
  ))
  const earlierBySetting = differences =>
    Object.fromEntries(differences.map(difference => [difference.setting, difference.earlier]))

  for (const testCase of SETTINGS_CASES.comparisons) {
    it(`agrees with the server: ${testCase.name}`, () => {
      const differences = settingsDifferences(onRecord(testCase.retained), testCase.current)
      expect(earlierBySetting(differences)).toEqual(testCase.expected)
    })
  }

  it('gives each difference as the server does', () => {
    expect(settingsDifferences(
      { upstream_direction: ['left'], model: ['old.pt'], distance_offset: ['0.0'] },
      { upstream_direction: 'right', model: 'old.pt', distance_offset: 1.5 }
    )).toEqual([
      { setting: 'upstream_direction', new: 'right', earlier: ['left'] },
      { setting: 'distance_offset', new: 1.5, earlier: ['0.0'] },
    ])
  })

  it('compares an offset as a number and anything else as it is written', () => {
    expect(isSameSetting('distance_offset', '2', 2.0)).toBe(true)
    expect(isSameSetting('distance_offset', '1e0', 1)).toBe(true)
    expect(isSameSetting('distance_offset', '2', 2.5)).toBe(false)
    // Not a number on record: differs, and is not taken for 0.
    expect(isSameSetting('distance_offset', 'unknown', 0)).toBe(false)
    expect(isSameSetting('distance_offset', ' ', 0)).toBe(false)
    expect(isSameSetting('model', '1.0', 1)).toBe(false)
    expect(isSameSetting('upstream_direction', 'left', 'left')).toBe(true)
    expect(isSameSetting('upstream_direction', 'Left', 'left')).toBe(false)
  })

  it('reads nothing known from an answer that names no settings', () => {
    const nothing = { upstream_direction: [], model: [], distance_offset: [] }
    expect(readKnownSettings(undefined)).toEqual(nothing)
    expect(readKnownSettings({})).toEqual(nothing)
    expect(readKnownSettings({ model: 'old.pt', upstream_direction: [null, 3, ''] })).toEqual(nothing)
    expect(settingsDifferences(nothing, { upstream_direction: 'right', model: 'a.pt', distance_offset: 0 })).toEqual([])
    expect(settingsDifferences(undefined, { upstream_direction: 'right' })).toEqual([])
  })

  for (const path of SETTINGS_CASES.model_paths) {
    it(`knows a model by its file name: ${path.posix} and ${path.windows}`, () => {
      for (const weights of [path.posix, path.windows]) {
        expect(weightsFileName(weights)).toBe(path.name)
        expect(formSettings({ customWeightsPath: weights, modelWeights: 'old.pt' }).model).toBe(path.name)
        expect(formSettings({ customWeightsPath: '', modelWeights: weights }).model).toBe(path.name)
      }
    })
  }

  it('reads a path without the quotes or spaces around it, as the server does', () => {
    expect(SETTINGS_CASES.quoted_paths.length).toBeGreaterThan(0)
    for (const { typed, path } of SETTINGS_CASES.quoted_paths) {
      expect(unquotePath(typed)).toBe(path)
    }
    expect(unquotePath(undefined)).toBe('')
  })

  for (const typed of SETTINGS_CASES.quoted_model_paths) {
    it(`knows a pasted weights file by its name: ${typed.posix} and ${typed.windows}`, () => {
      for (const weights of [typed.posix, typed.windows]) {
        expect(formSettings({ customWeightsPath: weights, modelWeights: 'old.pt' }).model).toBe(typed.name)
      }
    })
  }

  it('does not warn about a model only because its path was pasted with quotes', () => {
    const known = { upstream_direction: [], model: ['fish.pt'], distance_offset: [] }
    const pasted = formSettings({ customWeightsPath: '"C:\\models\\fish.pt"', modelWeights: 'old.pt' })
    expect(settingsDifferences(known, pasted)).toEqual([])
    // Only quotes in the field: nothing was given, so the model chosen
    // from the list is the one compared.
    expect(formSettings({ customWeightsPath: ' "" ', modelWeights: 'fish.pt' }).model).toBe('fish.pt')
  })

  // How the offset field stands while it holds no number.
  const FIELD = { empty: parseFloat(''), NaN }
  const asInTheForm = form => ({
    ...form,
    distanceOffset: typeof form.distanceOffset === 'object' ? FIELD[form.distanceOffset.field] : form.distanceOffset,
  })

  for (const testCase of SETTINGS_CASES.form_only) {
    it(`on the form: ${testCase.name}`, () => {
      const form = asInTheForm(testCase.form)
      if (typeof testCase.form.distanceOffset === 'object') expect(form.distanceOffset).toBeNaN()
      const differences = settingsDifferences(onRecord(testCase.retained), formSettings(form))
      expect(earlierBySetting(differences)).toEqual(testCase.expected)
    })
  }

  it('has nothing to compare for a setting the form has no value for', () => {
    expect(formSettings({ customWeightsPath: '', modelWeights: '', upstreamDirection: '', distanceOffset: NaN })).toEqual({
      upstream_direction: null,
      model: null,
      distance_offset: null,
    })
    expect(formSettings({
      customWeightsPath: ' C:\\models\\fish.pt ',
      modelWeights: 'old.pt',
      upstreamDirection: 'left',
      distanceOffset: 0,
    })).toEqual({ upstream_direction: 'left', model: 'fish.pt', distance_offset: 0 })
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
      return answer({
        finished: 125,
        unknown: 12,
        unknown_in_input: 0,
        input_finished: 0,
        known_settings: { upstream_direction: ['left'], model: ['model.pt', 'old.pt'] },
      })
    })
    expect(asked).toEqual(['/jobs/folder-check?input_path=%2Fdata%2Fin+put&output_dir=%2Fdata%2Fresults'])
    expect(check).toEqual({
      finished: 125,
      unknown: 12,
      unknownInInput: 0,
      inputFinished: 0,
      knownSettings: { upstream_direction: ['left'], model: ['model.pt', 'old.pt'], distance_offset: [] },
    })
  })

  it('reads no settings from a server that sends none', async () => {
    const check = await loadFolderCheck('/data/in', '', async () => answer({ finished: 3 }))
    expect(check.knownSettings).toEqual({ upstream_direction: [], model: [], distance_offset: [] })
    expect(inlineSettingsDifferences(check, { upstream_direction: 'right' })).toEqual([])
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

  describe('the settings warning on the form', () => {
    const check = {
      finished: 125,
      unknown: 0,
      unknownInInput: 0,
      inputFinished: 0,
      knownSettings: { upstream_direction: ['left'], model: ['model.pt'], distance_offset: ['0.0'] },
    }
    const form = {
      customWeightsPath: '',
      modelWeights: 'model.pt',
      upstreamDirection: 'left',
      distanceOffset: 0,
    }
    const titles = (folderCheck, fields) =>
      settingsDifferenceLines(inlineSettingsDifferences(folderCheck, formSettings(fields))).map(line => line.title)

    it('follows the settings as they are edited, from one answer about the folder', () => {
      expect(titles(check, form)).toEqual([])
      expect(titles(check, { ...form, upstreamDirection: 'right' })).toEqual(['Upstream direction differs.'])
      // Cleared as soon as the direction matches again.
      expect(titles(check, form)).toEqual([])
      expect(titles(check, { ...form, upstreamDirection: 'right', customWeightsPath: '/models/new.pt' })).toEqual([
        'Upstream direction differs.',
        'Model differs.',
      ])
      expect(titles(check, { ...form, distanceOffset: 1.5 })).toEqual(['Mark offset differs.'])
      expect(titles(check, { ...form, distanceOffset: NaN })).toEqual([])
    })

    it('is given only when Start would open no dialog', () => {
      const different = { ...form, upstreamDirection: 'right' }
      // The dialog gives the warning itself, for the choice made there.
      expect(titles({ ...check, inputFinished: 3 }, different)).toEqual([])
      // Not asked yet, or could not be asked.
      expect(titles(null, different)).toEqual([])
    })

    it('says nothing of a folder with no settings on record', () => {
      const older = { ...check, knownSettings: readKnownSettings(undefined) }
      expect(titles(older, { ...form, upstreamDirection: 'right' })).toEqual([])
    })
  })
})

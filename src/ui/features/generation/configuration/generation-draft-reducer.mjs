import { areJsonDtosEqual } from '../../../services/json-dto-equality.mjs'

const copySheetMap = (value) => Object.fromEntries(
  Object.entries(value ?? {}).map(([key, entry]) => [key, Array.isArray(entry) ? [...entry] : entry]),
)

export const initialGenerationDraftState = ({ projectId = null, promptRevisionKey = "", sheets = [] } = {}) => ({
  activeSheet: sheets[0] ?? "",
  backend: "builtin",
  builtinConcurrency: "4",
  customFieldsBySheet: Object.fromEntries(sheets.map((sheet) => [sheet, { inputImages: "", primaryRequest: "" }])),
  draftRevision: 0,
  enabledSheets: [...sheets],
  generationLimit: "5",
  preparedRevision: null,
  previewReferenceId: null,
  projectId,
  promptRevisionKey,
  referenceModeBySheet: Object.fromEntries(sheets.map((sheet) => [sheet, "none"])),
  savedRevision: null,
  selectedReferenceIdsBySheet: Object.fromEntries(sheets.map((sheet) => [sheet, []])),
  style: "anime",
  userEditRevision: 0,
})

const revised = (state, patch) => ({
  ...state,
  ...patch,
  draftRevision: state.draftRevision + 1,
})

const userEdited = (state, patch) => ({
  ...revised(state, patch),
  userEditRevision: state.userEditRevision + 1,
})

export function generationDraftReducer(state, action) {
  switch (action.type) {
    case "RESET_PROJECT":
      return initialGenerationDraftState({
        projectId: action.projectId,
        promptRevisionKey: action.promptRevisionKey,
        sheets: action.sheets,
      })
    case "HYDRATE_SAVED": { // Loading persisted state is a clean snapshot, never a user edit.
      if (state.projectId !== action.projectId
        || state.userEditRevision !== action.expectedUserEditRevision) return state
      const revision = state.draftRevision + 1
      return {
        ...state,
        ...action.snapshot,
        referenceModeBySheet: copySheetMap(action.snapshot.referenceModeBySheet),
        selectedReferenceIdsBySheet: copySheetMap(action.snapshot.selectedReferenceIdsBySheet),
        draftRevision: revision,
        savedRevision: null,
        preparedRevision: null,
      }
    }
    case "HYDRATE_CUSTOM_FIELDS": {
      if (state.projectId !== action.projectId || state.style !== action.style) return state
      if (areJsonDtosEqual(state.customFieldsBySheet, action.value)) return state
      return revised(state, { customFieldsBySheet: action.value })
    }
    case "SET_BACKEND":
      return { ...state, backend: action.value }
    case "SET_ACTIVE_SHEET":
      return { ...state, activeSheet: action.value, previewReferenceId: null }
    case "SET_PREVIEW_REFERENCE":
      return { ...state, previewReferenceId: action.value }
    case "EDIT":
      return userEdited(state, action.patch)
    case "PROMPT_REVISION_CHANGED":
      return state.promptRevisionKey === action.value
        ? state
        : revised(state, { promptRevisionKey: action.value })
    case "SAVE_CONFIRMED":
      return state.projectId === action.projectId && state.draftRevision === action.revision
        ? { ...state, savedRevision: action.revision }
        : state
    case "PREPARE_CONFIRMED":
      return state.projectId === action.projectId && state.draftRevision === action.revision
        ? { ...state, savedRevision: action.revision, preparedRevision: action.revision }
        : state
    case "PREPARE_STARTED":
      return state.projectId === action.projectId && state.draftRevision === action.revision
        ? { ...state, preparedRevision: null }
        : state
    case "QUEUE_DISCARDED":
      return state.projectId === action.projectId
        ? { ...state, preparedRevision: null }
        : state
    default:
      return state
  }
}

export const generationDraftIsSaved = (state) => state.savedRevision === state.draftRevision
export const generationDraftIsPrepared = (state) => state.preparedRevision === state.draftRevision

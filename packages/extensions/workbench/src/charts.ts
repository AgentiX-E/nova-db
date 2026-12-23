import type { JsonValue, ViewDescriptor } from '@agentix-e/novadb-specs';
import { attemptsStatement } from '@agentix-e/nl2charts-core';
import {
  COMPONENT_SPECS,
  MARK_GROUPS,
  compileChart,
  componentSignaturesHash,
  hostContractDigest,
  presentContractHash,
  presentationCodesHash,
  signatureOf,
} from '@agentix-e/nl2charts-openui';
import { isNl2ChartsError } from '@agentix-e/nl2charts-spec';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import { WORKBENCH_VIEW_CONTRACT, validateViewDescriptor } from './descriptor.ts';

/** Maximum rows accepted by one chart compilation. */
export const MAX_CHART_ROWS = 50_000;

/** Deterministic chunk size for streamed OpenUI Lang programs. */
export const OPENUI_STREAM_CHUNK_CHARS = 24;

/** Input keys that name a statement or executable text and are refused by name. */
export const DENIED_CHART_INPUT_KEYS: readonly string[] = Object.freeze([
  'sql',
  'statement',
  'queryText',
  'ddl',
  'script',
  'exec',
]);

export interface ChartContractReport {
  readonly hostContractDigest: string;
  readonly digests: {
    readonly marks: string;
    readonly components: string;
    readonly codes: string;
  };
  readonly marks: number;
  readonly components: readonly string[];
  readonly presentedFrom: 'server';
}

/**
 * Report the installed presentation contract. When a pinned digest is supplied
 * the report fails closed with `E_VIEW_CONTRACT_DRIFT` before any view renders.
 */
export function chartContract(pinnedDigest?: string): ChartContractReport {
  const report: ChartContractReport = {
    hostContractDigest: hostContractDigest(),
    digests: {
      marks: presentContractHash(),
      components: componentSignaturesHash(),
      codes: presentationCodesHash(),
    },
    marks: new Set(Object.values(MARK_GROUPS).flat()).size,
    components: COMPONENT_SPECS.map((spec) => signatureOf(spec)),
    presentedFrom: 'server',
  };
  if (pinnedDigest !== undefined && report.hostContractDigest !== pinnedDigest) {
    throw new NovaError(
      'E_VIEW_CONTRACT_DRIFT',
      `pinned presentation contract ${pinnedDigest} does not match installed ${report.hostContractDigest}`,
      { pinned: pinnedDigest, actual: report.hostContractDigest },
    );
  }
  return report;
}

/** Map an nl2charts failure onto the NovaDB problem taxonomy. */
export function mapChartError(error: unknown): NovaError {
  if (!isNl2ChartsError(error)) {
    return new NovaError('E_VIEW_UNMAPPED', 'presentation layer failed with an unrecognised error');
  }
  const code: string = error.code;
  const detail = error.message;
  switch (code) {
    case 'NL2C_E_GUARD_REJECTED':
      return new NovaError('E_VIEW_GUARD_REJECTED', detail, { cause: code });
    case 'NL2C_E_INVALID_INPUT':
    case 'NL2C_E_INVALID_IR':
    case 'NL2C_E_CONTRACT_VIOLATION':
      return new NovaError('E_VIEW_BAD_INPUT', detail, { cause: code });
    case 'NL2C_E_LIMIT_EXCEEDED':
      return new NovaError('E_VIEW_LIMIT_EXCEEDED', detail, { cause: code });
    case 'NL2C_E_TIMEOUT':
      return new NovaError('E_VIEW_TIMEOUT', detail, { cause: code });
    case 'NL2C_E_ENGINE_UNAVAILABLE':
    case 'NL2C_E_LLM_UNAVAILABLE':
      return new NovaError('E_VIEW_BACKEND_UNAVAILABLE', detail, { cause: code });
    case 'NL2C_E_NOT_SUPPORTED':
    case 'NL2C_E_UNSUPPORTED_QUESTION':
      return new NovaError('E_VIEW_NOT_SUPPORTED', detail, { cause: code });
    case 'NL2C_E_EMPTY_RESULT':
      return new NovaError('E_VIEW_EMPTY_RESULT', detail, { cause: code });
    case 'NL2C_E_ENGINE_FAILED':
    case 'NL2C_E_LLM_REJECTED':
    case 'NL2C_E_LLM_INVALID_RESPONSE':
    case 'NL2C_E_LLM_TRUNCATED':
      return new NovaError('E_VIEW_PRESENTATION_FAILED', detail, { cause: code });
    default:
      return new NovaError('E_VIEW_UNMAPPED', `unmapped presentation error ${code}`, { cause: code });
  }
}

export interface ChartBoardRequest {
  readonly question: string;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly columns?: readonly string[];
  readonly preferredMark?: string;
  readonly title?: string;
  readonly queryRef?: string;
  readonly queryRefOrder?: 'as-given' | 'sorted';
}

export interface CompiledBoard {
  readonly view: ViewDescriptor;
  readonly numericProps: number;
}

function requireOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Compile an executed result set into a `chart.board` descriptor. The mark is
 * chosen by the deterministic chart kernel, the payload carries only a row
 * reference, and `numericProps` reports the number of numeric props (always 0).
 */
export function compileChartBoard(request: ChartBoardRequest): CompiledBoard {
  if (!isPlainObject(request)) throw new NovaError('E_VIEW_BAD_INPUT', 'chart request must be an object');
  const question = request.question;
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'question must be a non-empty string');
  }
  if (attemptsStatement(question)) {
    throw new NovaError('E_VIEW_GUARD_REJECTED', 'question is shaped like a SQL statement', {
      cause: 'NL2C_E_GUARD_REJECTED',
    });
  }
  const rows = request.rows;
  if (!Array.isArray(rows)) throw new NovaError('E_VIEW_BAD_INPUT', 'rows must be an array');
  if (rows.length === 0) {
    throw new NovaError('E_VIEW_EMPTY_RESULT', 'the result set has no rows, so there is nothing to draw');
  }
  if (rows.length > MAX_CHART_ROWS) {
    throw new NovaError('E_VIEW_LIMIT_EXCEEDED', `result set exceeds the ${MAX_CHART_ROWS} row chart limit`, {
      rows: rows.length,
      limit: MAX_CHART_ROWS,
    });
  }
  if (rows.some((row) => !isPlainObject(row))) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'every row must be a JSON object');
  }
  let columns: readonly string[] | undefined;
  if (request.columns !== undefined) {
    if (
      !Array.isArray(request.columns) ||
      request.columns.some((column) => typeof column !== 'string' || column.length === 0)
    ) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'columns must be an array of non-empty strings');
    }
    columns = [...request.columns];
  }
  const preferredMark = requireOptionalString(request.preferredMark, 'preferredMark');
  const title = requireOptionalString(request.title, 'title');
  const queryRef = requireOptionalString(request.queryRef, 'queryRef');
  let queryRefOrder: 'as-given' | 'sorted' | undefined;
  if (request.queryRefOrder !== undefined) {
    if (request.queryRefOrder !== 'as-given' && request.queryRefOrder !== 'sorted') {
      throw new NovaError('E_VIEW_BAD_INPUT', "queryRefOrder must be 'as-given' or 'sorted'");
    }
    queryRefOrder = request.queryRefOrder;
  }
  let compiled;
  try {
    compiled = compileChart({
      question,
      rows,
      ...(columns === undefined ? {} : { columns }),
      ...(preferredMark === undefined ? {} : { preferredMark }),
      ...(title === undefined ? {} : { title }),
      ...(queryRef === undefined ? {} : { queryRef }),
      ...(queryRefOrder === undefined ? {} : { queryRefOrder }),
    });
  } catch (error) {
    throw mapChartError(error);
  }
  const payload: Record<string, JsonValue> = {
    queryRef: compiled.props.queryRef,
    alt: compiled.props.alt,
    mark: compiled.mark,
    decidedBy: compiled.decidedBy,
    preferredMarkAdopted: compiled.preferredMarkAdopted,
  };
  const { view } = validateViewDescriptor({
    kind: 'chart.board',
    ...(title === undefined ? {} : { title }),
    contract: { ...WORKBENCH_VIEW_CONTRACT },
    payload,
  });
  return { view, numericProps: compiled.numericProps };
}

/** Compile a `chart.board` descriptor into an OpenUI Lang program without importing the renderer. */
export function openUiProgram(view: ViewDescriptor): string {
  if (view.kind !== 'chart.board') {
    throw new NovaError('E_ADAPTER_UNSUPPORTED', `openui adapter does not support kind ${view.kind}`, {
      kind: view.kind,
    });
  }
  const queryRef = view.payload.queryRef;
  const alt = view.payload.alt;
  if (typeof queryRef !== 'string' || typeof alt !== 'string') {
    throw new NovaError('E_BAD_DESCRIPTOR', 'chart.board payload needs string queryRef and alt');
  }
  const args = [JSON.stringify(queryRef), JSON.stringify(alt)];
  if (view.title !== undefined) args.push(JSON.stringify(view.title));
  return `root = Nl2Chart(${args.join(', ')})`;
}

/** Characters that end a token when they appear outside a string literal. */
const TOKEN_BOUNDARY = /[^A-Za-z0-9_$]/;

/**
 * Collect every position where a chunk may be cut without splitting a token:
 * positions after whitespace or punctuation that lie outside a double-quoted
 * OpenUI Lang string literal (escaped quotes stay inside the literal, and the
 * closing quote itself is punctuation).
 */
function tokenBoundaries(program: string): readonly number[] {
  const boundaries: number[] = [];
  let inString = false;
  let escaped = false;
  for (let index = 0; index < program.length; index += 1) {
    const char = program[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
        boundaries.push(index + 1);
      }
    } else if (char === '"') {
      inString = true;
    } else if (TOKEN_BOUNDARY.test(char)) {
      boundaries.push(index + 1);
    }
  }
  return boundaries;
}

/**
 * Split a compiled OpenUI Lang program into deterministic bounded chunks for
 * incremental delivery. Each chunk is at most `chunkChars` characters and the
 * concatenation always equals the program, so repeated streams are identical.
 * Boundaries prefer token edges after whitespace or punctuation outside string
 * literals, so identifiers, numbers and string literals stay whole whenever a
 * token boundary fits in the window; a single token longer than the window is
 * cut at the bound as a fallback.
 */
export function splitOpenUiChunks(
  program: string,
  chunkChars: number = OPENUI_STREAM_CHUNK_CHARS,
): readonly string[] {
  if (typeof program !== 'string' || program.length === 0) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'OpenUI program must be a non-empty string');
  }
  if (!Number.isInteger(chunkChars) || chunkChars < 1 || chunkChars > 1024) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'OpenUI stream chunk size must be an integer between 1 and 1024');
  }
  const boundaries = tokenBoundaries(program);
  const chunks: string[] = [];
  let start = 0;
  let pointer = 0;
  while (start < program.length) {
    const limit = Math.min(program.length, start + chunkChars);
    let cut = limit;
    if (limit < program.length) {
      while (pointer < boundaries.length && boundaries[pointer]! <= start) pointer += 1;
      let look = pointer;
      while (look < boundaries.length && boundaries[look]! <= limit) {
        cut = boundaries[look]!;
        look += 1;
      }
    }
    chunks.push(program.slice(start, cut));
    start = cut;
  }
  return chunks;
}

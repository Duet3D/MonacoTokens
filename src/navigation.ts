import type * as monaco from "monaco-editor-core/esm/vs/editor/editor.api.js";

import { gcodeData } from "./gcodes";
import { getMachineContext } from "./objectmodel/machine-context";
import { isInsideExpression } from "./providers";

/**
 * Host callbacks behind the Ctrl+Click links in G-code files. Monaco can only follow a definition into a model
 * that already exists, so targets outside the edited file (macro files, object model paths) are document links
 * that the host opens. No links are offered until a handler is registered.
 */
export interface DuetLinkHandler {
	/** Open a file on the machine, e.g. `0:/sys/homeall.g` */
	openFile(filename: string): void;
	/** Show an object model path such as `move.axes[0].letter` */
	openObjectModelPath?(path: string): void;
	/** Object model links are hidden while this returns false, e.g. because the host's viewer is unloaded */
	canOpenObjectModelPath?(): boolean;
}

const FILE_SCHEME = "duet-file";
const OBJECT_MODEL_SCHEME = "duet-om";

/** Lines scanned for links, same bound as the local variable scanner so sliced jobs stay cheap */
const MAX_LINK_LINES = 5000;

let linkHandler: DuetLinkHandler | null = null;

/**
 * Install the host callbacks that open macro files and object model paths when a link is followed. Monaco keeps
 * one opener list per page, so this is registered once rather than per editor
 */
export function registerDuetLinkHandler(monacoInstance: typeof monaco, handler: DuetLinkHandler): monaco.IDisposable {
	linkHandler = handler;
	const opener = monacoInstance.editor.registerLinkOpener({
		open(resource) {
			if (resource.scheme === FILE_SCHEME) {
				handler.openFile(resource.path.substring(1));
				return true;
			}
			if (resource.scheme === OBJECT_MODEL_SCHEME && handler.openObjectModelPath) {
				handler.openObjectModelPath(resource.path.substring(1));
				return true;
			}
			return false;
		}
	});
	return {
		dispose() {
			opener.dispose();
			if (linkHandler === handler) {
				linkHandler = null;
			}
		}
	};
}

// #region Line helpers

/** Cut a line at the first `;` that is not inside a string */
function stripComment(line: string): string {
	let inString = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "\"") {
			inString = !inString;
		} else if (ch === ";" && !inString) {
			return line.substring(0, i);
		}
	}
	return line;
}

/** Odd quote count means the text ends inside a string, `""` escapes cancel out */
function endsInsideString(text: string): boolean {
	let count = 0;
	for (const ch of text) {
		if (ch === "\"") {
			count++;
		}
	}
	return (count % 2) !== 0;
}

function indentOf(line: string): number {
	return line.length - line.trimStart().length;
}

/** Resolve a filename the way RRF does: volume paths stay, rooted paths go to volume 0, the rest is relative to the default directory */
function resolveFilename(filename: string, directory: string): string {
	if (/^\d+:/.test(filename)) {
		return filename;
	}
	if (filename.startsWith("/")) {
		return "0:" + filename;
	}
	return directory.replace(/\/+$/, "") + "/" + filename;
}

function declarationRegex(kind: string, name: string): RegExp {
	return new RegExp(`^\\s*${kind}\\s+(${name})\\b`);
}

// #endregion

// #region Variable definitions

/**
 * Find the declaration a `var.<name>` reference on `usageLine` resolves to. Variables are block scoped, so a
 * declaration only counts while no line between it and the usage is indented less than it - that line would have
 * closed the declaring block.
 */
function findVariableDeclaration(model: monaco.editor.ITextModel, name: string, usageLine: number): monaco.IRange | null {
	const regex = declarationRegex("var", name);
	let minIndent = indentOf(model.getLineContent(usageLine));
	for (let lineNumber = usageLine - 1; lineNumber >= 1; lineNumber--) {
		const line = model.getLineContent(lineNumber);
		if (stripComment(line).trim() === "") {
			continue;
		}
		const indent = indentOf(line);
		const match = regex.exec(line);
		if (match && indent <= minIndent) {
			const column = line.indexOf(match[1], indent + 3) + 1;
			return { startLineNumber: lineNumber, startColumn: column, endLineNumber: lineNumber, endColumn: column + name.length };
		}
		minIndent = Math.min(minIndent, indent);
	}
	return null;
}

/** Find the first `global <name>` declaration in the model */
function findGlobalDeclaration(model: monaco.editor.ITextModel, name: string): monaco.IRange | null {
	const regex = declarationRegex("global", name);
	const lineCount = model.getLineCount();
	for (let lineNumber = 1; lineNumber <= lineCount; lineNumber++) {
		const line = model.getLineContent(lineNumber);
		const match = regex.exec(line);
		if (match) {
			const column = line.indexOf(match[1], indentOf(line) + 6) + 1;
			return { startLineNumber: lineNumber, startColumn: column, endLineNumber: lineNumber, endColumn: column + name.length };
		}
	}
	return null;
}

/** Collect the names of all `global` declarations in the first `maxLines` lines */
function collectGlobalDeclarations(model: monaco.editor.ITextModel, maxLines: number): Set<string> {
	const names = new Set<string>();
	const lineCount = Math.min(model.getLineCount(), maxLines);
	for (let lineNumber = 1; lineNumber <= lineCount; lineNumber++) {
		const match = /^\s*global\s+([A-Za-z_]\w*)/.exec(model.getLineContent(lineNumber));
		if (match) {
			names.add(match[1]);
		}
	}
	return names;
}

function provideVariableDefinition(model: monaco.editor.ITextModel, position: monaco.Position): monaco.languages.LocationLink[] | null {
	const code = stripComment(model.getLineContent(position.lineNumber));
	const referenceRegex = /(?<![\w.])(var|global)\.([A-Za-z_]\w*)/g;
	let match: RegExpExecArray | null;
	while ((match = referenceRegex.exec(code)) !== null) {
		const startColumn = match.index + 1;
		const endColumn = startColumn + match[0].length;
		if (position.column < startColumn || position.column > endColumn) {
			continue;
		}
		if (endsInsideString(code.substring(0, match.index))) {
			return null;
		}
		const range = (match[1] === "var") ? findVariableDeclaration(model, match[2], position.lineNumber) : findGlobalDeclaration(model, match[2]);
		if (!range) {
			return null;
		}
		return [{
			uri: model.uri,
			range,
			originSelectionRange: { startLineNumber: position.lineNumber, startColumn, endLineNumber: position.lineNumber, endColumn }
		}];
	}
	return null;
}

// #endregion

// #region Links

/**
 * Link the filename argument of M98/M37 (`P"..."`) and M23/M32 (quoted or bare). RRF looks up relative macro
 * names in the system directory and relative job names in the G-code directory
 */
function addFileLinks(monacoInstance: typeof monaco, links: monaco.languages.ILink[], code: string, lineNumber: number, systemDir: string, gcodesDir: string): void {
	const codeRegex = /(?<![\w.'])M(23|32|37|98)(?![\w.])/gi;
	let match: RegExpExecArray | null;
	while ((match = codeRegex.exec(code)) !== null) {
		const codeEnd = match.index + match[0].length;
		const prefix = code.substring(0, codeEnd);
		if (endsInsideString(prefix) || isInsideExpression(prefix)) {
			continue;
		}

		const rest = code.substring(codeEnd);
		let argument: RegExpExecArray | null;
		let filename: string | undefined;
		if (match[1] === "98" || match[1] === "37") {
			argument = /(?<=^|\s)[Pp]"([^"]*)"/.exec(rest);
			filename = argument?.[1];
		} else {
			argument = /^\s*(?:"([^"]*)"|([^\s"{]+))/.exec(rest);
			filename = argument?.[1] ?? argument?.[2];
		}
		if (!argument || !filename) {
			continue;
		}

		const startColumn = codeEnd + argument.index + argument[0].lastIndexOf(filename) + 1;
		const target = resolveFilename(filename, (match[1] === "98") ? systemDir : gcodesDir);
		links.push({
			range: { startLineNumber: lineNumber, startColumn, endLineNumber: lineNumber, endColumn: startColumn + filename.length },
			url: monacoInstance.Uri.from({ scheme: FILE_SCHEME, path: "/" + target }),
			tooltip: `Open ${target}`
		});
	}
}

const GCODE_DOC_URL = "https://docs.duet3d.com/User_manual/Reference/Gcodes/";

let documentedGcodes: Set<string> | null = null;

/**
 * Link every G/M/T-code in the dictionary to its documentation page. RRF starts a new command at every G or M
 * outside strings and expressions, while a T only starts one when no G or M precedes it on the line
 */
function addGcodeDocLinks(links: monaco.languages.ILink[], code: string, lineNumber: number): void {
	documentedGcodes ??= new Set(gcodeData.map((info) => info.code));
	if (/^\s*[a-z]{2,}\b/.test(code)) {
		// Meta commands such as `var M5 = 1` hold no codes
		return;
	}
	const codeRegex = /(?<![A-Za-z_.'])(?:([GM])(\d+)(?:\.(\d+))?(?![\d.])|T\d*(?![A-Za-z]))/gi;
	let haveGM = false;
	let match: RegExpExecArray | null;
	while ((match = codeRegex.exec(code)) !== null) {
		const prefix = code.substring(0, match.index);
		if (endsInsideString(prefix) || isInsideExpression(prefix)) {
			continue;
		}

		let page = "T";
		if (match[1]) {
			haveGM = true;
			page = match[1].toUpperCase() + Number(match[2]) + (match[3] ? "." + Number(match[3]) : "");
		} else if (haveGM) {
			continue;
		}
		if (!documentedGcodes.has(page)) {
			continue;
		}

		const startColumn = match.index + 1;
		links.push({
			range: { startLineNumber: lineNumber, startColumn, endLineNumber: lineNumber, endColumn: startColumn + match[0].length },
			url: GCODE_DOC_URL + page.replace(".", "_"),
			tooltip: `Open the ${page} documentation`
		});
	}
}

function objectModelStep(current: unknown, key: string | number): unknown {
	if (current === null || typeof current !== "object") {
		return undefined;
	}
	const value = (current instanceof Map) ? current.get(String(key)) : (current as Record<string | number, unknown>)[key];
	return (typeof value === "function") ? undefined : value;
}

/**
 * Link every segment of an object model path inside an expression to the path up to that segment, as long as the
 * live model has a value there. Globals declared in the same file get a definition instead
 */
function addObjectModelLinks(monacoInstance: typeof monaco, links: monaco.languages.ILink[], code: string, lineNumber: number, objectModel: unknown, declaredGlobals: Set<string>): void {
	const chainRegex = /(?<![\w.'])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d+\])+/g;
	let chain: RegExpExecArray | null;
	while ((chain = chainRegex.exec(code)) !== null) {
		const prefix = code.substring(0, chain.index);
		if (endsInsideString(prefix) || !isInsideExpression(prefix)) {
			continue;
		}

		const segmentRegex = /\.?([A-Za-z_]\w*)((?:\[\d+\])*)/y;
		let current = objectModel;
		let segment: RegExpExecArray | null;
		let segmentIndex = 0;
		while ((segment = segmentRegex.exec(chain[0])) !== null) {
			if (segmentIndex === 1 && chain[0].startsWith("global.") && declaredGlobals.has(segment[1])) {
				break;
			}
			current = objectModelStep(current, segment[1]);
			for (const index of segment[2].matchAll(/\[(\d+)\]/g)) {
				current = objectModelStep(current, Number(index[1]));
			}
			if (current === undefined) {
				break;
			}

			const startColumn = chain.index + segment.index + segment[0].length - segment[1].length - segment[2].length + 1;
			const path = chain[0].substring(0, segment.index + segment[0].length);
			links.push({
				range: { startLineNumber: lineNumber, startColumn, endLineNumber: lineNumber, endColumn: startColumn + segment[1].length + segment[2].length },
				url: monacoInstance.Uri.from({ scheme: OBJECT_MODEL_SCHEME, path: "/" + path }),
				tooltip: `Show ${path} in the object model`
			});
			segmentIndex++;
		}
	}
}

function provideLinks(monacoInstance: typeof monaco, model: monaco.editor.ITextModel): monaco.languages.ILinksList {
	const links: monaco.languages.ILink[] = [];
	if (!linkHandler) {
		return { links };
	}

	const machineModel = getMachineContext()?.model;
	const systemDir = machineModel?.directories?.system || "0:/sys";
	const gcodesDir = machineModel?.directories?.gCodes || "0:/gcodes";
	const objectModel = (machineModel && linkHandler.openObjectModelPath && linkHandler.canOpenObjectModelPath?.() !== false) ? machineModel : null;
	const declaredGlobals = objectModel ? collectGlobalDeclarations(model, MAX_LINK_LINES) : new Set<string>();

	const lineCount = Math.min(model.getLineCount(), MAX_LINK_LINES);
	for (let lineNumber = 1; lineNumber <= lineCount; lineNumber++) {
		const code = stripComment(model.getLineContent(lineNumber));
		addGcodeDocLinks(links, code, lineNumber);
		addFileLinks(monacoInstance, links, code, lineNumber, systemDir, gcodesDir);
		if (objectModel) {
			addObjectModelLinks(monacoInstance, links, code, lineNumber, objectModel, declaredGlobals);
		}
	}
	return { links };
}

// #endregion

/**
 * Register the Ctrl+Click navigation for a G-code language: go-to-definition for `var.` and `global.` references
 * declared in the same file, and document links for G/M/T-code documentation, macro files and object model paths
 */
export function registerNavigationProvidersFor(monacoInstance: typeof monaco, languageId: string): monaco.IDisposable[] {
	return [
		monacoInstance.languages.registerDefinitionProvider(languageId, {
			provideDefinition: (model, position) => provideVariableDefinition(model, position)
		}),
		monacoInstance.languages.registerLinkProvider(languageId, {
			provideLinks: (model) => provideLinks(monacoInstance, model)
		})
	];
}

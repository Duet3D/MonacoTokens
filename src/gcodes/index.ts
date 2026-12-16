import gcodeDataJson from "./gcodes.json";

/**
 * One enumerated value of a parameter (e.g. "1" for G1 H meaning "Stop on endstop")
 */
export interface GcodeParameterValue {
	/**
	 * Literal value as it appears in source (e.g. "0", "1", "-1"). An array lists equivalent literals that mean
	 * the same thing, e.g. M669 K accepts both the kinematics name and its legacy number ("coreXY" and "1").
	 */
	value: string | string[];
	/** Human-readable meaning */
	description: string;
}

/**
 * Description of one parameter letter that a G/M/T-code accepts
 */
export interface GcodeParameter {
	/** Single uppercase parameter letter (e.g. "X", "S") */
	letter: string;
	/** Human-readable description shown in tooltips and completion items */
	description: string;
	/** Optional enumeration of valid values, rendered as a table in tooltips */
	values?: GcodeParameterValue[];
	/** If set, this parameter is deprecated; the string is shown as the reason (e.g. "Use M18 S<timeout> instead") */
	deprecated?: string;
}

/**
 * Description of a value that follows the code letter directly without a parameter letter (e.g. the tool
 * number after T, the message after M117). Named after DSF's `UnprecedentedParameter` concept: the value
 * has no parameter letter preceding it. Accepts literals, quoted strings, or `{...}` expressions.
 */
export interface GcodeUnprecedentedParameter {
	/** Label shown in the signature, e.g. "<n>" */
	label: string;
	/** Description shown in the tooltip when this position is active */
	description: string;
}

/**
 * Description of a parameter that exists once per machine axis (e.g. the per-axis speed limits of M203). Instead of
 * listing X/Y/Z/U/... explicitly, a code carries a single `axisParameter` that the completion provider expands into
 * one `GcodeParameter` per axis at runtime, so the suggestion list matches the machine that is actually connected.
 */
export interface GcodeAxisParameter {
	/** Description shown for each generated axis parameter. The placeholder `{axis}` is replaced with the axis letter. */
	description: string;
	/** Optional enumeration of valid values, shared by every generated axis parameter */
	values?: GcodeParameterValue[];
	/**
	 * Whether the parameter list follows the live machine configuration. Defaults to `true`: expand to the axes the
	 * connected machine reports (falling back to the standard letters when no machine is connected). Set to `false`
	 * for axis-defining codes (e.g. M584, M669) that must offer every standard axis letter regardless of configuration.
	 */
	dynamic?: boolean;
	/** Axis letters that never take this parameter (e.g. Z for M557) */
	exclude?: string[];
}

/**
 * Description of one G/M/T-code (RRF dialect)
 */
export interface GcodeInfo {
	/** Code identifier as it appears in source, e.g. "G1", "M104", "M203" */
	code: string;
	/** One-line summary shown in the completion dropdown and in hover headers */
	summary: string;
	/** Optional longer prose description shown above the parameter list in the signature-help doc panel */
	description?: string;
	/** Optional value that follows the code letter directly (e.g. the tool number for T, the message for M117) */
	unprecedentedParameter?: GcodeUnprecedentedParameter;
	/** Parameter letters this code understands */
	parameters: GcodeParameter[];
	/** Per-axis parameter expanded into one entry per configured axis at completion time (e.g. M203 speed limits) */
	axisParameter?: GcodeAxisParameter;
	/** If set, this code is deprecated; the string is shown as the reason */
	deprecated?: string;
}

/**
 * Curated dataset of G/M/T-codes used to drive Monaco completion and hover providers.
 * Sourced from gcode-data.json so it can be regenerated automatically from an upstream reference (docs.duet3d.com or DuetScreen) without touching TypeScript.
 */
export const gcodeData: GcodeInfo[] = gcodeDataJson as GcodeInfo[];

/**
 * Look up an entry by code. Accepts mixed-case ("g1", "M104", ...) by upper-casing the leading letter
 * before matching against the canonical "G1" / "M104" / "T" form stored in gcodeData.
 */
export function findGcode(code: string): GcodeInfo | undefined
{
	if (!code) {
		return undefined;
	}
	const canonical = code[0].toUpperCase() + code.substring(1);
	return gcodeData.find(g => g.code === canonical);
}
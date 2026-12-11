import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020";

export interface ToolInputIssue {
  instancePath: string;
  keyword: string;
  message: string;
  expected?: unknown;
}

export interface ToolInputRejection {
  kind: "invalid-input";
  issues: ToolInputIssue[];
  executed: false;
}

const schemaCompiler = new Ajv2020({
  allErrors: true,
  strict: false,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  // Keeps the rejected value on each error so the refusal can name what arrived
  // and what was allowed instead of only quoting the keyword.
  verbose: true,
});

/** Host copy of an advertised tool schema. Never mutates the advertised object. */
export function hostValidationSchema(parameters: Record<string, unknown>): Record<string, unknown> {
  const schema = structuredClone(parameters || {}) as Record<string, unknown>;
  if (!schema.type) schema.type = "object";
  if (
    schema.type === "object"
    && schema.additionalProperties === undefined
    && schema.properties
    && typeof schema.properties === "object"
  ) {
    // Closed objects with an advertised property map. Combinators without
    // `properties` keep the author's additionalProperties decision.
    schema.additionalProperties = false;
  }
  return schema;
}

export function compileToolSchema(name: string, parameters: Record<string, unknown>): ValidateFunction {
  const schema = hostValidationSchema(parameters);
  try {
    return schemaCompiler.compile(schema);
  } catch (error) {
    throw new Error(
      `tool "${name}" schema failed to compile: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Short, model-readable rendering of the value that was rejected. */
function renderReceived(value: unknown): string {
  if (value === undefined) return "";
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) return "";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

export function toToolInputIssues(errors: ErrorObject[] | null | undefined): ToolInputIssue[] {
  return (errors || []).map((error) => {
    const missing = typeof error.params?.missingProperty === "string" ? error.params.missingProperty : "";
    const additional = typeof error.params?.additionalProperty === "string" ? error.params.additionalProperty : "";
    const suffix = missing || additional;
    const instancePath = `${error.instancePath || ""}${suffix ? `/${suffix}` : ""}` || "/";
    // Name the allowed values and the value that arrived. "must be equal to one
    // of the allowed values" leaves the model to guess both, which costs a turn
    // for something the host already knows.
    const allowedValues = (error.params as { allowedValues?: unknown[] } | undefined)?.allowedValues;
    const allowed = Array.isArray(allowedValues)
      ? allowedValues.map((value) => (typeof value === "string" ? value : renderReceived(value))).join(" | ")
      : "";
    const received = renderReceived((error as { data?: unknown }).data);
    const message = allowed
      ? `must be one of: ${allowed}${received ? ` (received ${received})` : ""}`
      : `${error.message || "invalid"}${received ? ` (received ${received})` : ""}`;
    return {
      instancePath,
      keyword: error.keyword,
      message,
      expected: error.params,
    };
  });
}

export function summarizeIssues(issues: ToolInputIssue[]): string {
  return issues
    .slice(0, 6)
    .map((issue) => `${issue.instancePath} ${issue.keyword}: ${issue.message}`)
    .join("; ");
}

export function validateWith(
  validate: ValidateFunction,
  args: Record<string, unknown>,
): ToolInputRejection | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      kind: "invalid-input",
      executed: false,
      issues: [{
        instancePath: "/",
        keyword: "type",
        message: "arguments should be an object",
        expected: "object",
      }],
    };
  }
  if (validate(args)) return null;
  const issues = toToolInputIssues(validate.errors);
  return {
    kind: "invalid-input",
    executed: false,
    issues: issues.length
      ? issues
      : [{ instancePath: "/", keyword: "unknown", message: "invalid arguments" }],
  };
}

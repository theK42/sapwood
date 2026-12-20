// JSON Schema for `json` fields (DESIGN §5.3): the part of it that game data needs, checked
// by validation and read by the web app's panel to generate a form.
//
// Understood: `type` (one or a list), `enum`, `const`, `properties`, `required`,
// `additionalProperties` (false or a schema), `items`, `minItems`, `maxItems`, `uniqueItems`,
// `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`,
// `pattern`, and `anyOf`. Other keywords (`$ref`, `if`, formats…) are ignored, so a schema
// that uses them checks less than it says, never more.

export interface JsonSchemaIssue {
  /** Where in the value: `""` for the whole, then `.key` and `[0]`, as validation writes paths. */
  path: string;
  message: string;
}

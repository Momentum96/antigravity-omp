import { parser as javascript } from "@lezer/javascript";
import { parser as python } from "@lezer/python";

// Only the kernel's tool receiver is special. Do not search/replace user text,
// comments, regexes or unrelated objects. Only read.path can carry a skill alias.
export function mapCellTools(
  args: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
  skills?: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const { language, code } = args;
  if (typeof code !== "string" || !code.includes("tool") || (language !== "js" && language !== "py")) return args;
  const tree = (language === "js" ? javascript : python).parse(code);
  let shadowEnd = 0;
  const edits: { from: number; to: number; value: string }[] = [];
  const text = (node: { from: number; to: number }) => code.slice(node.from, node.to);
  const restore = skills !== undefined;
  const aliases = restore ? names : new Map(Array.from(names, ([host, alias]) => [alias, host]));
  const table = JSON.stringify(Object.fromEntries(aliases));
  // A computed tool[name] can be used by a helper across cells. Resolve its
  // key exactly once, without changing the global proxy or wrapping the cell.
  const lookup = language === "js"
    ? '((k)=>({__proto__:null,...' + table + '})[k]??k)('
    : '(lambda k: ' + table + '.get(k,k))(';
  tree.iterate({
    enter(ref) {
      if (ref.from < shadowEnd || (ref.name !== "VariableName" && ref.name !== "VariableDefinition") || text(ref) !== "tool") return;
      const target = ref.node.parent;
      if (!target) return;
      // A local binding shadows the kernel bridge in this function or block.
      if (target.name === "ParamList" || ref.name === "VariableDefinition" ||
        (target.name === "AssignStatement" && target.firstChild?.from === ref.from)) {
        let scope = target.parent;
        while (scope?.parent && !["Block", "Body", "Script", "ArrowFunction", "FunctionDefinition", "FunctionDeclaration", "FunctionExpression", "LambdaExpression"].includes(scope.name)) {
          scope = scope.parent;
        }
        shadowEnd = scope?.to ?? target.to;
        return;
      }
      if (target.firstChild?.from !== ref.from || (target.name !== "MemberExpression" && target.name !== "CallExpression")) return;
      const member = target.name === "MemberExpression";
      const list = member ? target.getChild("Subscript") ?? target : target.getChild("ArgList");
      let key = target.getChild("PropertyName") ?? list?.getChild(member ? "[" : "(")?.nextSibling;
      while (key?.name.endsWith("Comment")) key = key.nextSibling;
      if (!key || key.name === ")" || key.name === "]" || key.type.isError) return;
      const raw = text(key);
      const property = key.name === "PropertyName";
      const literal = key.name === "String" || (key.name === "TemplateString" && !key.getChild("Interpolation"));
      if (!property && !literal) {
        if (!aliases.size) return;
        if (raw.startsWith(lookup) && raw.endsWith(")")) {
          if (!restore) {
            edits.push({ from: key.from, to: key.from + lookup.length, value: "" });
            edits.push({ from: key.to - 1, to: key.to, value: "" });
          }
        } else if (restore) {
          edits.push({ from: key.from, to: key.from, value: lookup });
          edits.push({ from: key.to, to: key.to, value: ")" });
        }
        return;
      }
      const name = property ? raw : raw.slice(1, -1);
      const mapped = names.get(name);
      if (mapped) {
        const quote = property ? 0 : 1;
        edits.push({ from: key.from + quote, to: key.to - quote, value: mapped });
      }
      if (!skills?.size || (mapped ?? name) !== "read") return;
      const call = member ? target.parent : target;
      if (call?.name !== "CallExpression") return;
      const params = call.getChild("ArgList");
      const object = params?.getChild("ObjectExpression") ?? params?.getChild("DictionaryExpression");
      const fields = object?.name === "ObjectExpression" ? object.getChildren("Property") : [object ?? params];
      for (const field of fields) {
        for (const value of field?.getChildren("String") ?? []) {
          const separator = value.prevSibling;
          const label = separator?.prevSibling;
          if (!separator || !label || ![":", "="].includes(text(separator)) || !/^(path|"path"|'path')$/.test(text(label))) continue;
          const uri = /^['"](skill:\/\/[^/:?#'"\s]+)/.exec(text(value))?.[1];
          const path = uri && skills.get(uri);
          if (uri && path) edits.push({ from: value.from + 1, to: value.from + 1 + uri.length, value: path });
        }
      }
    },
  });
  if (!edits.length) return args;
  let result = code;
  for (const { from, to, value } of edits.sort((a, b) => b.from - a.from)) {
    result = result.slice(0, from) + value + result.slice(to);
  }
  return { ...args, code: result };
}

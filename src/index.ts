/*
Babel plugin that prefixes TypeScript `private` and `protected` class members
with `_`, and rewrites the references to them.

Pair it with a minifier that mangles properties matching the prefix (terser:
`mangle.properties.regex: /^_/`), and every private member is renamed to a
short name in the production bundle. The prefix becomes a build step instead
of a naming rule:

    class Tree {
        private container: HTMLElement;        ->  _container

        public open() {                        ->  open (untouched)
            this.render();                     ->  this._render()
        }

        private render() {}                    ->  _render
    }

The plugin is idempotent: a member whose name already starts with the prefix is
left alone, so it is safe to run over source that is already prefixed by hand.

Options
    prefix          string, default "_"
    accessibility   array, default ["private", "protected"]
    root            string, default process.cwd(): where the tsconfig search
                    starts, and what `aliases` are relative to.
    tsconfig        string or false: the tsconfig.json to take the compiler
                    options from, relative to `root`. By default the nearest
                    tsconfig.json from `root` upward; `false` for built-in
                    defaults (strict, ESNext, bundler module resolution).
    aliases         object, default {}: import prefix -> directory, for the
                    non-relative imports that are project files
                    ({ "app/": "./src/" }). Added to the `paths` of the
                    compiler options; a tsconfig that already maps them
                    needs nothing here.
    prefixPublicMembers
                    boolean, default false: also rename the public members
                    (with or without a `public` modifier: methods, properties,
                    accessors, statics) of every class that is not listed in
                    `excludeClasses`. The public members of an excluded class
                    are the public API.
    entry           string or array: the library's entry module(s), relative
                    to `root`. What they export, and every type their exports
                    reach, is the public API; everything else is renamed: the
                    public members of the other classes (as with
                    `prefixPublicMembers`) and the properties of the other
                    interfaces and object types, at their accesses, object
                    literals and patterns. A property that a value flows
                    into or out of shares the decision of the property on
                    the other side; one that flows to `any`, `unknown`, an
                    index signature, `obj[key]` or `in` keeps its name. See
                    `buildAnalysis`. A member tagged `@hidden` or `@internal`
                    is not part of the API (a field only while no instance of
                    its class is enumerated).
    excludeClasses  array, default []: names of the classes whose public
                    members keep their names.
    excludeFunctions
                    array, default []: names of the functions whose object
                    parameter keys keep their names under `prefixParameterKeys`.
    excludeMembers  array, default []: member names that are never renamed,
                    in any class. The methods of the built-in protocols
                    (`toString`, `valueOf`, `toJSON`, `then`, the custom
                    element callbacks, ...) are never renamed anyway: they are
                    called by the runtime, not by name in the code.
    includePackages array, default []: names of packages in node_modules whose
                    TypeScript source is compiled along with the project, and
                    is renamed like project code. TypeScript must resolve
                    their imports to that source (`paths` in the tsconfig),
                    not to a declaration file.
    prefixParameterKeys
                    boolean, default false: also rename the keys of the object
                    pattern parameters of renamed methods and constructors
                    (`render({ node })` -> `render({ _node: node })`), and
                    the keys of the object literals passed to them, wherever
                    the call resolves to such a method or constructor. The
                    constructor follows the public members: its keys are
                    renamed when the class is not excluded and
                    `prefixPublicMembers` is on, or when the constructor is
                    private or protected.
                    Functions get the same treatment: a function declaration
                    or a variable holding an arrow or function expression,
                    called directly by name in its file or through an import,
                    except the names in `excludeFunctions`. A function that
                    is also used as a value (passed as a callback, stored)
                    keeps its keys: its objects then come from elsewhere.

How references are found

The plugin runs the TypeScript type checker over the file and the files it
imports, and asks it what every `object.x` refers to. A reference is renamed
when it resolves to a member of a project class, whatever the path there:
`this`, `super`, a typed variable or parameter, a union, a generic, the result
of a call, the element of an array, a callback parameter, a cast. A reference
whose type the checker does not know (`any`, an unresolved import) is left
alone, as is a member that also exists on an interface or a class from a
package.

A subclass follows the decisions of its base classes: the topmost project
class that declares a name decides whether it is renamed, so that an override
ends up under the same name as the method it overrides, and a public member
that an excluded base class keeps stays in the subclass as well. A member that
a base class from outside the project already has (`HTMLElement.focus`) is
never renamed.

The compiler options come from the project's tsconfig.json, so module
resolution, `paths` and `lib` are the project's own. One TypeScript program
per project is kept for the lifetime of the process and updated as files come
in, so a watch mode pays for the type checker once.
*/

import type {
    NodePath,
    PluginAPI,
    PluginObject,
    types as t,
} from "@babel/core";

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export interface Options {
    /** Default ["private", "protected"]. */
    accessibility?: string[];
    /** Import prefix -> directory, resolved against `root`. */
    aliases?: Record<string, string>;
    /**
     * The entry module(s) of a library, relative to `root`. What they export
     * is the public API; everything else is renamed: the public members of
     * the classes the API does not reach, and the properties of the
     * interfaces and object types it does not reach. Implies
     * `prefixPublicMembers`.
     */
    entry?: string | string[];
    /** Classes whose public members `prefixPublicMembers` leaves alone. */
    excludeClasses?: string[];
    /** Functions whose object parameter keys `prefixParameterKeys` leaves alone. */
    excludeFunctions?: string[];
    /** Member names that are never renamed, in any class. Default []. */
    excludeMembers?: string[];
    /**
     * Packages in node_modules whose TypeScript source is treated as project
     * code. TypeScript must resolve their imports to the source, not to a
     * declaration file. Default [].
     */
    includePackages?: string[];
    /** Default "_". */
    prefix?: string;
    /**
     * Also rename the keys of object pattern parameters of renamed methods
     * and constructors, and of the object literals passed to them. Default
     * false.
     */
    prefixParameterKeys?: boolean;
    /**
     * Also rename the public members of every class not in `excludeClasses`.
     * Default false.
     */
    prefixPublicMembers?: boolean;
    /** Default process.cwd(). */
    root?: string;
    /**
     * The tsconfig.json to read the compiler options from, relative to
     * `root`. Default: the nearest tsconfig.json from `root` upward. `false`
     * uses built-in defaults instead.
     */
    tsconfig?: false | string;
}

// Members that the runtime or a library calls by name, whatever the class:
// the conversion protocols, thenables, iterators, and the callbacks of a
// custom element. Never renamed.
const PROTOCOL_MEMBERS = new Set([
    "adoptedCallback",
    "attributeChangedCallback",
    "catch",
    "connectedCallback",
    "disconnectedCallback",
    "finally",
    "formAssociatedCallback",
    "formDisabledCallback",
    "formResetCallback",
    "formStateRestoreCallback",
    "next",
    "observedAttributes",
    "return",
    "then",
    "throw",
    "toJSON",
    "toLocaleString",
    "toString",
    "valueOf",
]);

const CONSTRUCTOR = "constructor";

// ---------------------------------------------------------------------------
// The TypeScript program of a project
//
// One language service per project, shared by every file Babel hands in. The
// files being transformed are served from memory, as Babel sees them; the
// files they import are read from disk, versioned by mtime so that a watch
// mode picks up their changes.

interface Project {
    /** The result of the whole-program analysis that `entry` needs. */
    analysis: null | { result: Analysis; signature: string };
    service: ts.LanguageService;
    /** The files handed to the plugin, as Babel gave them. */
    sources: Map<string, { text: string; version: number }>;
}

// What the `entry` option decides for the whole program, by declaration key
// (see `getDeclarationKey`), so that it survives a new program with the same
// sources.
interface Analysis {
    /** Per property declaration that takes part in a flow: renamed or not. */
    decisions: Map<string, boolean>;
    /** The classes that the public API reaches. */
    publicClasses: Set<string>;
    /**
     * The classes whose instances are enumerated (`for in`, `Object.keys`,
     * `obj[key]`, passed to `unknown`): their fields are read by name.
     */
    enumeratedClasses: Set<string>;
    /** The property declarations that the public API reaches. */
    publicProperties: Set<string>;
}

const projects = new Map<string, Project>();

// Shared by all projects, so that the lib files are parsed once.
const documentRegistry = ts.createDocumentRegistry();

const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    resolveJsonModule: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ESNext,
};

const findTsconfig = (
    root: string,
    tsconfig: false | string | undefined,
): string | undefined => {
    if (tsconfig === false) {
        return undefined;
    }

    if (tsconfig != null) {
        return path.resolve(root, tsconfig);
    }

    return ts.findConfigFile(root, (file) => ts.sys.fileExists(file));
};

const readCompilerOptions = (
    tsconfigPath: string | undefined,
): ts.CompilerOptions => {
    if (tsconfigPath == null) {
        return { ...DEFAULT_COMPILER_OPTIONS };
    }

    const result = ts.readConfigFile(tsconfigPath, (file) =>
        ts.sys.readFile(file),
    );

    if (result.error) {
        throw new Error(
            `prefix-private-members: cannot read ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(result.error.messageText, "\n")}`,
        );
    }

    const parsed = ts.parseJsonConfigFileContent(
        result.config,
        ts.sys,
        path.dirname(tsconfigPath),
    );

    return parsed.options;
};

const createCompilerOptions = (
    root: string,
    tsconfigPath: string | undefined,
    aliases: Record<string, string>,
): ts.CompilerOptions => {
    const options: ts.CompilerOptions = {
        ...readCompilerOptions(tsconfigPath),
        // The plugin only reads types; a .js file handed in must be in the
        // program too.
        allowJs: true,
        // Babel parses every file as a module. A file without imports or
        // exports is a script to TypeScript, whose `class Node` would then
        // clash with the DOM global of that name.
        moduleDetection: ts.ModuleDetectionKind.Force,
        noEmit: true,
    };
    const aliasEntries = Object.entries(aliases);

    if (aliasEntries.length > 0) {
        const paths = { ...options.paths };

        for (const [alias, target] of aliasEntries) {
            paths[`${alias}*`] = [path.join(path.resolve(root, target), "*")];
        }

        options.paths = paths;
        // What relative `paths` are resolved against; ours are absolute, but
        // the option is required whenever `paths` is set.
        options.pathsBasePath = root;
    }

    return options;
};

const createProject = (
    root: string,
    compilerOptions: ts.CompilerOptions,
    entries: string[],
): Project => {
    const sources = new Map<string, { text: string; version: number }>();

    const host: ts.LanguageServiceHost = {
        directoryExists: (directory) => ts.sys.directoryExists(directory),
        fileExists: (file) => ts.sys.fileExists(file),
        getCompilationSettings: () => compilerOptions,
        getCurrentDirectory: () => root,
        getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
        getDirectories: (directory) => ts.sys.getDirectories(directory),
        getScriptFileNames: () => [...new Set([...entries, ...sources.keys()])],
        getScriptSnapshot: (file) => {
            const source = sources.get(file);

            if (source) {
                return ts.ScriptSnapshot.fromString(source.text);
            }

            const text = ts.sys.readFile(file);

            return text == null
                ? undefined
                : ts.ScriptSnapshot.fromString(text);
        },
        getScriptVersion: (file) => {
            const source = sources.get(file);

            if (source) {
                return String(source.version);
            }

            try {
                return String(fs.statSync(file).mtimeMs);
            } catch {
                return "0";
            }
        },
        readDirectory: (directory, extensions, exclude, include, depth) =>
            ts.sys.readDirectory(
                directory,
                extensions,
                exclude,
                include,
                depth,
            ),
        readFile: (file, encoding) => ts.sys.readFile(file, encoding),
        realpath: (file) => ts.sys.realpath?.(file) ?? file,
    };

    return {
        analysis: null,
        service: ts.createLanguageService(host, documentRegistry),
        sources,
    };
};

const getProject = (
    root: string,
    tsconfig: false | string | undefined,
    aliases: Record<string, string>,
    entries: string[],
    includePackages: string[],
): Project => {
    const tsconfigPath = findTsconfig(root, tsconfig);
    const key = JSON.stringify([
        root,
        tsconfigPath,
        Object.entries(aliases),
        entries,
        includePackages,
    ]);
    let project = projects.get(key);

    if (!project) {
        project = createProject(
            root,
            createCompilerOptions(root, tsconfigPath, aliases),
            entries,
        );
        projects.set(key, project);
    }

    return project;
};

// ---------------------------------------------------------------------------
// TypeScript AST helpers

type ClassMemberDeclaration =
    | ts.GetAccessorDeclaration
    | ts.MethodDeclaration
    | ts.PropertyDeclaration
    | ts.SetAccessorDeclaration;

type FunctionLike =
    ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression;

const isClassMemberDeclaration = (
    node: ts.Node,
): node is ClassMemberDeclaration =>
    ts.isPropertyDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node);

const isFunctionLike = (node: ts.Node): node is FunctionLike =>
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node);

// A key for a declaration that is the same in every program built from the
// same sources.
const getDeclarationKey = (node: ts.Node): string =>
    `${node.getSourceFile().fileName}:${node.pos}:${node.end}:${node.kind}`;

const NODE_MODULES = "/node_modules/";

// The part of a file name after the innermost node_modules directory, that
// starts with the package name; null for a file outside node_modules.
const getPackagePath = (fileName: string): null | string => {
    const index = fileName.lastIndexOf(NODE_MODULES);

    return index === -1 ? null : fileName.slice(index + NODE_MODULES.length);
};

// JavaScript is left out: it has no types to go by.
const isTypeScriptSource = (file: ts.SourceFile): boolean =>
    !file.isDeclarationFile && /\.[cm]?tsx?$/.test(file.fileName);

// Whether a string literal names the module of an import or export that
// brings in names: not `import "module"`.
const isModuleSpecifier = (node: ts.StringLiteral): boolean => {
    const { parent } = node;

    return (
        (ts.isImportDeclaration(parent) && parent.importClause != null) ||
        ts.isExportDeclaration(parent) ||
        (ts.isCallExpression(parent) &&
            parent.expression.kind === ts.SyntaxKind.ImportKeyword) ||
        (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent))
    );
};

const isPrivateOrProtected = (node: ts.Declaration): boolean => {
    const memberAccessibility = getAccessibility(node);

    return (
        memberAccessibility === "private" ||
        memberAccessibility === "protected" ||
        ts.getNameOfDeclaration(node)?.kind === ts.SyntaxKind.PrivateIdentifier
    );
};

// A member that the documentation hides: `@hidden` (TypeDoc) or `@internal`
// (TSDoc). Public to the files of the library only.
const HIDDEN_TAGS = new Set(["hidden", "internal"]);

const isHidden = (node: ts.Node): boolean =>
    ts.getJSDocTags(node).some((tag) => HIDDEN_TAGS.has(tag.tagName.text));

const isTypeReference = (type: ts.Type): type is ts.TypeReference =>
    (type.flags & ts.TypeFlags.Object) !== 0 &&
    ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0;

const isObjectLike = (type: ts.Type): boolean =>
    (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0;

const flattenUnion = (type: ts.Type): readonly ts.Type[] =>
    type.isUnion() ? type.types : [type];

const isCallLike = (
    node: ts.Node,
): node is ts.CallExpression | ts.NewExpression =>
    ts.isCallExpression(node) || ts.isNewExpression(node);

// The name of a declaration, when it is a plain identifier or string.
const getTsName = (node: ts.Node): null | string => {
    const name = ts.getNameOfDeclaration(node as ts.Declaration);

    if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
        return name.text;
    }

    return null;
};

const getAccessibility = (node: ts.Declaration): null | string => {
    const flags = ts.getCombinedModifierFlags(node);

    if (flags & ts.ModifierFlags.Private) {
        return "private";
    }

    if (flags & ts.ModifierFlags.Protected) {
        return "protected";
    }

    if (flags & ts.ModifierFlags.Public) {
        return "public";
    }

    return null;
};

const isTsStatic = (node: ts.Declaration): boolean =>
    (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static) !== 0;

const isExported = (node: ts.Declaration): boolean =>
    (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;

// `constructor(private element: HTMLElement)`: a parameter that declares a
// member.
const isTsParameterProperty = (
    node: ts.ParameterDeclaration,
): node is ts.ParameterDeclaration & { name: ts.Identifier } =>
    ts.isIdentifier(node.name) &&
    (ts.getCombinedModifierFlags(node) &
        (ts.ModifierFlags.AccessibilityModifier |
            ts.ModifierFlags.Override |
            ts.ModifierFlags.Readonly)) !==
        0;

const getHeritageTypes = (
    classNode: ts.ClassLikeDeclaration,
    token: ts.SyntaxKind.ExtendsKeyword | ts.SyntaxKind.ImplementsKeyword,
): readonly ts.ExpressionWithTypeArguments[] =>
    classNode.heritageClauses?.find((clause) => clause.token === token)
        ?.types ?? [];

// The keys of an object binding pattern that can be renamed: not computed,
// not a rest element.
const getTsPatternKeys = (pattern: ts.ObjectBindingPattern): string[] =>
    pattern.elements.flatMap((element) => {
        if (element.dotDotDotToken) {
            return [];
        }

        const key = element.propertyName ?? element.name;

        return ts.isIdentifier(key) || ts.isStringLiteral(key)
            ? [key.text]
            : [];
    });

// Per parameter of a function-like declaration, the keys of its object
// pattern; null when there is no object pattern among the parameters.
const getTsParameterKeys = (
    declaration: ts.SignatureDeclaration,
): (null | string[])[] | null => {
    const keys = declaration.parameters.map((parameter) =>
        ts.isObjectBindingPattern(parameter.name)
            ? getTsPatternKeys(parameter.name)
            : null,
    );

    return keys.some((parameterKeys) => parameterKeys != null) ? keys : null;
};

// The same, without the parameters that have a type annotation: in entry mode
// the analysis renames the keys of those by their type, at the pattern and at
// every object that reaches it, literal or not.
const getUntypedParameterKeys = (
    declaration: ts.SignatureDeclaration,
): (null | string[])[] | null => {
    const keys = getTsParameterKeys(declaration)?.map((parameterKeys, index) =>
        declaration.parameters[index]?.type == null ? parameterKeys : null,
    );

    return keys?.some((parameterKeys) => parameterKeys != null) ? keys : null;
};

// A function with a name to call it by: a declaration, or the initializer of
// a variable.
const getFunctionName = (fn: FunctionLike): null | string => {
    if (ts.isFunctionDeclaration(fn)) {
        return fn.name?.text ?? null;
    }

    const { parent } = fn;

    return ts.isVariableDeclaration(parent) &&
        parent.initializer === fn &&
        ts.isIdentifier(parent.name)
        ? parent.name.text
        : null;
};

// Whether the declaration of a function has an `export` modifier.
const isExportedFunction = (fn: FunctionLike): boolean => {
    if (ts.isFunctionDeclaration(fn)) {
        return isExported(fn);
    }

    const statement = fn.parent.parent.parent;

    return (
        ts.isVariableStatement(statement) &&
        (ts
            .getModifiers(statement)
            ?.some(
                (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
            ) ??
            false)
    );
};

const isPlainTsObjectLiteral = (node: ts.Node | undefined): boolean =>
    node != null &&
    ts.isObjectLiteralExpression(node) &&
    node.properties.every((property) => !ts.isSpreadAssignment(property));

// Whether an interface or type alias is declared in this file without being
// exported: a type that only this file can name.
const isPrivateType = (sourceFile: ts.SourceFile, name: string): boolean =>
    sourceFile.statements.some(
        (statement) =>
            (ts.isInterfaceDeclaration(statement) ||
                ts.isTypeAliasDeclaration(statement)) &&
            statement.name.text === name &&
            !isExported(statement),
    );

// Whether the object parameters of a function are typed with types private
// to its file. For a function that other files can call, that is the sign
// that the objects are written at the calls: an object of an exported type
// may come from anywhere, like the options a library user passes in.
const hasPrivateParameterTypes = (
    fn: FunctionLike,
    sourceFile: ts.SourceFile,
): boolean =>
    fn.parameters.every((parameter) => {
        if (!ts.isObjectBindingPattern(parameter.name)) {
            return true;
        }

        const { type } = parameter;

        if (type == null) {
            return false;
        }

        return (
            ts.isTypeLiteralNode(type) ||
            (ts.isTypeReferenceNode(type) &&
                ts.isIdentifier(type.typeName) &&
                isPrivateType(sourceFile, type.typeName.text))
        );
    });

// How a file uses a function of its own. The keys of its object parameters
// can only be renamed when every object it receives is a literal written at
// a call: a function that is also passed around as a value, or called with an
// object built elsewhere, gets its objects from somewhere the plugin does not
// see. The check goes by name over the whole file, which is on the safe side
// for a name that is declared twice.
interface FunctionUse {
    /** Whether other files can reach the function. */
    exported: boolean;
    /** Whether every use is a call with a literal for each object parameter. */
    safe: boolean;
}

const analyzeFunctionUse = (
    fn: FunctionLike,
    name: string,
    sourceFile: ts.SourceFile,
): FunctionUse => {
    const patternIndexes = fn.parameters.flatMap((parameter, index) =>
        ts.isObjectBindingPattern(parameter.name) ? [index] : [],
    );
    const use: FunctionUse = { exported: isExportedFunction(fn), safe: true };

    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === name) {
            const { parent } = node;
            const call =
                ts.isCallExpression(parent) && parent.expression === node
                    ? parent
                    : null;
            const isDeclaration =
                (ts.isFunctionDeclaration(parent) && parent.name === node) ||
                (ts.isVariableDeclaration(parent) && parent.name === node) ||
                ts.isImportSpecifier(parent) ||
                ts.isImportClause(parent);
            const isExportUse =
                ts.isExportSpecifier(parent) || ts.isExportAssignment(parent);
            const isPropertyName =
                (ts.isPropertyAccessExpression(parent) &&
                    parent.name === node) ||
                ((ts.isPropertyAssignment(parent) ||
                    ts.isMethodDeclaration(parent) ||
                    ts.isPropertyDeclaration(parent) ||
                    ts.isPropertySignature(parent) ||
                    ts.isMethodSignature(parent)) &&
                    parent.name === node);
            const isType =
                ts.isTypeReferenceNode(parent) ||
                ts.isTypeQueryNode(parent) ||
                ts.isInterfaceDeclaration(parent) ||
                ts.isTypeAliasDeclaration(parent);

            if (isExportUse) {
                use.exported = true;
            } else if (call) {
                for (const index of patternIndexes) {
                    const argument = call.arguments[index];

                    if (argument && !isPlainTsObjectLiteral(argument)) {
                        use.safe = false;
                    }
                }
            } else if (!isDeclaration && !isPropertyName && !isType) {
                use.safe = false;
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(sourceFile);

    return use;
};

// ---------------------------------------------------------------------------
// Babel AST helpers

type ClassBodyMember = t.ClassBody["body"][number];

type MemberNode =
    | t.ClassAccessorProperty
    | t.ClassMethod
    | t.ClassProperty
    | t.TSDeclareMethod;

type PropertyAccess = t.MemberExpression | t.OptionalMemberExpression;

type NamedFunction =
    t.ArrowFunctionExpression | t.FunctionDeclaration | t.FunctionExpression;

// Everything a class body can hold, of which only the four member types below
// are ours to rename; a static block or an index signature has no name.
const isMemberNode = (member: ClassBodyMember): member is MemberNode =>
    member.type === "ClassMethod" ||
    member.type === "ClassProperty" ||
    member.type === "ClassAccessorProperty" ||
    member.type === "TSDeclareMethod";

const getName = (node: t.Node): null | string => {
    if (node.type === "Identifier") {
        return node.name;
    }

    if (node.type === "StringLiteral") {
        return node.value;
    }

    return null;
};

const setName = (node: t.Node, name: string): void => {
    if (node.type === "Identifier") {
        node.name = name;
    } else if (node.type === "StringLiteral") {
        node.value = name;
    }
};

const getMemberKey = (member: ClassBodyMember): null | t.Node => {
    if (!isMemberNode(member) || member.computed) {
        return null;
    }

    return member.key;
};

const isMethodNode = (
    member: MemberNode,
): member is t.ClassMethod | t.TSDeclareMethod =>
    member.type === "ClassMethod" || member.type === "TSDeclareMethod";

const isConstructor = (member: ClassBodyMember): boolean =>
    isMemberNode(member) &&
    isMethodNode(member) &&
    member.kind === "constructor";

// The object pattern of a parameter: `{ node }` or `{ node } = {}`.
const getObjectPattern = (parameter: t.Node): null | t.ObjectPattern => {
    if (parameter.type === "ObjectPattern") {
        return parameter;
    }

    if (
        parameter.type === "AssignmentPattern" &&
        parameter.left.type === "ObjectPattern"
    ) {
        return parameter.left;
    }

    return null;
};

// Whether a parameter carries a type annotation: `{ node }: Params`.
const isTypedParameter = (parameter: t.Node): boolean => {
    const pattern = getObjectPattern(parameter);

    return pattern?.typeAnnotation != null;
};

// The keys of an object pattern or literal that can be renamed: not computed,
// not a spread or rest element.
const getObjectKeys = (
    object: t.ObjectExpression | t.ObjectPattern,
): string[] =>
    object.properties.flatMap((property) => {
        if (
            (property.type !== "ObjectProperty" &&
                property.type !== "ObjectMethod") ||
            property.computed
        ) {
            return [];
        }

        const name = getName(property.key);

        return name == null ? [] : [name];
    });

const getParameterProperties = (
    member: ClassBodyMember,
): t.TSParameterProperty[] => {
    if (member.type !== "ClassMethod" || member.kind !== "constructor") {
        return [];
    }

    return member.params.filter(
        (param): param is t.TSParameterProperty =>
            param.type === "TSParameterProperty",
    );
};

const getParameterIdentifier = (
    parameterProperty: t.TSParameterProperty,
): t.Node => {
    const { parameter } = parameterProperty;

    if (parameter.type === "AssignmentPattern") {
        return parameter.left;
    }

    return parameter;
};

// A function declaration, or a variable holding an arrow or function
// expression: a function that is called by name.
const getDeclaredFunction = (node: t.Node): NamedFunction | null => {
    if (node.type === "FunctionDeclaration") {
        return node;
    }

    if (
        node.type === "VariableDeclarator" &&
        node.id.type === "Identifier" &&
        (node.init?.type === "ArrowFunctionExpression" ||
            node.init?.type === "FunctionExpression")
    ) {
        return node.init;
    }

    return null;
};

// A literal whose keys can all be renamed: no spread, whose keys are unknown.
const isPlainObjectLiteral = (node: t.Node | undefined): boolean =>
    node?.type === "ObjectExpression" &&
    node.properties.every((property) => property.type !== "SpreadElement");

const getPropertyName = (node: PropertyAccess): null | string => {
    if (node.computed) {
        return null;
    }

    return getName(node.property);
};

// A parameter property declares a member *and* a binding, and Babel does not
// track that binding in its scope info, so the references in the constructor
// body are renamed by hand.
const renameParameter = (
    constructorPath: NodePath<t.ClassMethod>,
    identifier: t.Node,
    name: string,
    newName: string,
): void => {
    setName(identifier, newName);

    constructorPath.get("body").traverse({
        Identifier(path) {
            if (path.node.name !== name) {
                return;
            }

            // A binding with this name means an inner declaration shadows the
            // parameter.
            if (path.scope.getBinding(name)) {
                return;
            }

            const { parentPath } = path;
            const isAssignmentTarget =
                parentPath.isAssignmentExpression() &&
                parentPath.node.left === path.node;

            if (path.isReferencedIdentifier() || isAssignmentTarget) {
                path.node.name = newName;
            }
        },
    });
};

// ---------------------------------------------------------------------------
// Matching the Babel AST to the TypeScript AST
//
// Both parsers give every node its offsets in the source text. A name is
// looked up by its start, and any other node by its end: the start of a
// declaration depends on where each parser puts its modifiers, and Babel's
// identifiers stretch over their type annotation, so neither alone matches.

interface NodeIndex {
    byEnd: Map<number, ts.Node[]>;
    byStart: Map<number, ts.Node[]>;
}

const indexNodes = (sourceFile: ts.SourceFile): NodeIndex => {
    const index: NodeIndex = { byEnd: new Map(), byStart: new Map() };

    const add = (map: Map<number, ts.Node[]>, key: number, node: ts.Node) => {
        const nodes = map.get(key);

        if (nodes) {
            nodes.push(node);
        } else {
            map.set(key, [node]);
        }
    };

    const visit = (node: ts.Node): void => {
        add(index.byEnd, node.end, node);

        // A binding pattern too: Babel's pattern of a typed parameter
        // stretches over the type annotation, so its end does not match.
        if (
            ts.isIdentifier(node) ||
            ts.isStringLiteral(node) ||
            ts.isObjectBindingPattern(node)
        ) {
            add(index.byStart, node.getStart(sourceFile), node);
        }

        ts.forEachChild(node, visit);
    };

    visit(sourceFile);

    return index;
};

// ---------------------------------------------------------------------------
// The plugin

export default function prefixPrivateMembers(
    api: PluginAPI,
    options: Options = {},
): PluginObject {
    const prefix = options.prefix ?? "_";
    const accessibility = new Set(
        options.accessibility ?? ["private", "protected"],
    );
    const prefixPublicMembers = options.prefixPublicMembers ?? false;
    const prefixParameterKeys = options.prefixParameterKeys ?? false;
    const excludeClasses = new Set(options.excludeClasses ?? []);
    const excludeMembers = new Set(options.excludeMembers ?? []);
    const excludeFunctions = new Set(options.excludeFunctions ?? []);
    const includePackages = options.includePackages ?? [];
    const root = path.resolve(options.root ?? process.cwd());
    const aliases = options.aliases ?? {};
    const entries = (
        options.entry == null
            ? []
            : Array.isArray(options.entry)
              ? options.entry
              : [options.entry]
    ).map((entry) => path.resolve(root, entry));
    // With entries the public API is known, and everything else is renamed.
    const entryMode = entries.length > 0;

    // Whether a module specifier, or a path below node_modules, belongs to a
    // package in `includePackages`.
    const isInIncludedPackage = (modulePath: string): boolean =>
        includePackages.some(
            (name) => modulePath === name || modulePath.startsWith(`${name}/`),
        );

    // A name that already starts with the prefix is left alone, so that the
    // plugin is idempotent.
    const getNewName = (name: string): null | string =>
        name.startsWith(prefix) ? null : `${prefix}${name}`;

    // Whether a class renames its public members: only when asked to, and
    // not for the excluded classes. An anonymous class cannot be excluded.
    const renamesPublicMembers = (
        classNode: ts.ClassLikeDeclaration,
        analysis: Analysis | null,
    ): boolean => {
        if (classNode.name != null && excludeClasses.has(classNode.name.text)) {
            return false;
        }

        if (analysis) {
            return !analysis.publicClasses.has(getDeclarationKey(classNode));
        }

        return prefixPublicMembers;
    };

    // Whether a member with this name and modifier is one to rename, going
    // by those alone. For the constructor this decides about the keys of its
    // object parameters; its name always stays.
    const isRenamedMember = (
        name: string,
        memberAccessibility: null | string,
        publicMembers: boolean,
    ): boolean => {
        if (PROTOCOL_MEMBERS.has(name) || excludeMembers.has(name)) {
            return false;
        }

        if (
            memberAccessibility != null &&
            accessibility.has(memberAccessibility)
        ) {
            return true;
        }

        const isPublic =
            memberAccessibility == null || memberAccessibility === "public";

        return isPublic && publicMembers;
    };

    // Renames the given keys of an object literal or pattern:
    // `{ node, level: 1 }` -> `{ _node: node, _level: 1 }`.
    const renameObjectKeys = (
        object: t.ObjectExpression | t.ObjectPattern,
        keys: string[],
    ): void => {
        for (const property of object.properties) {
            if (
                (property.type !== "ObjectProperty" &&
                    property.type !== "ObjectMethod") ||
                property.computed
            ) {
                continue;
            }

            const name = getName(property.key);
            const newName =
                name != null && keys.includes(name) ? getNewName(name) : null;

            if (newName == null) {
                continue;
            }

            if (property.key.type === "Identifier") {
                // A new node: the key of a shorthand property may be the very
                // same node as its value.
                property.key = api.types.identifier(newName);
            } else {
                setName(property.key, newName);
            }

            if (property.type === "ObjectProperty") {
                property.shorthand = false;
            }
        }
    };

    // Renames the keys of the object patterns among the parameters of a
    // method or function.
    const renameParameterKeys = (
        member: t.Function | t.TSDeclareMethod,
    ): void => {
        for (const parameter of member.params) {
            const pattern = getObjectPattern(parameter);

            // In entry mode a typed pattern goes by its type, see
            // `planPattern`.
            if (pattern && !(entryMode && isTypedParameter(parameter))) {
                renameObjectKeys(pattern, getObjectKeys(pattern));
            }
        }
    };

    return {
        name: "prefix-private-members",
        visitor: {
            Program(programPath, state) {
                const filename =
                    state.filename ??
                    path.join(root, "prefix-private-members.ts");
                const project = getProject(
                    root,
                    options.tsconfig,
                    aliases,
                    entries,
                    includePackages,
                );
                const source = project.sources.get(filename);
                const { code } = state.file;

                if (source?.text !== code) {
                    project.sources.set(filename, {
                        text: code,
                        version: (source?.version ?? 0) + 1,
                    });
                }

                const program = project.service.getProgram();
                const sourceFile = program?.getSourceFile(filename);

                if (!program || !sourceFile) {
                    throw new Error(
                        `prefix-private-members: TypeScript did not load ${filename}`,
                    );
                }

                const checker = program.getTypeChecker();
                const index = indexNodes(sourceFile);
                // Set before anything is decided, in entry mode.
                let analysis: Analysis | null = null;

                // The TypeScript node that a Babel node was parsed from.
                const findTsNode = <T extends ts.Node>(
                    node: t.Node,
                    test: (candidate: ts.Node) => candidate is T,
                ): T | undefined =>
                    node.end == null
                        ? undefined
                        : index.byEnd.get(node.end)?.find(test);

                const findTsName = (
                    node: t.Node,
                ): ts.Identifier | ts.StringLiteral | undefined =>
                    node.start == null
                        ? undefined
                        : index.byStart
                              .get(node.start)
                              ?.find(
                                  (
                                      candidate,
                                  ): candidate is
                                      ts.Identifier | ts.StringLiteral =>
                                      ts.isIdentifier(candidate) ||
                                      ts.isStringLiteral(candidate),
                              );

                const describeNode = (node: ts.Node): string => {
                    const file = node.getSourceFile();
                    const { line } = file.getLineAndCharacterOfPosition(
                        node.getStart(file),
                    );

                    return `${file.fileName}:${line + 1}`;
                };

                // -------------------------------------------------------
                // Deciding about class members

                const isProjectFile = (file: ts.SourceFile): boolean => {
                    const packagePath = getPackagePath(file.fileName);

                    if (packagePath != null) {
                        return (
                            isInIncludedPackage(packagePath) &&
                            isTypeScriptSource(file)
                        );
                    }

                    return (
                        !program.isSourceFileFromExternalLibrary(file) &&
                        !program.isSourceFileDefaultLibrary(file)
                    );
                };

                // The source of an included package is renamed, so a file
                // that imports it must see that source too: going by a
                // declaration file, it would keep the names.
                const checkIncludedImports = (): void => {
                    if (includePackages.length === 0) {
                        return;
                    }

                    for (const node of [...index.byStart.values()].flat()) {
                        if (
                            !ts.isStringLiteral(node) ||
                            !isModuleSpecifier(node) ||
                            !isInIncludedPackage(node.text)
                        ) {
                            continue;
                        }

                        const file = checker
                            .getSymbolAtLocation(node)
                            ?.declarations?.find(ts.isSourceFile);

                        if (!file || !isTypeScriptSource(file)) {
                            throw new Error(
                                `prefix-private-members: "${node.text}" at ${describeNode(node)} is in includePackages, but TypeScript resolves it to ${file?.fileName ?? "nothing"} instead of its TypeScript source. Map it to the source with \`paths\` in the tsconfig.`,
                            );
                        }
                    }
                };

                checkIncludedImports();

                // The class that a class extends: a class declared in a
                // project file, or something else (a class from a package,
                // a mixin call), whose members the checker still knows.
                const getBaseClass = (
                    classNode: ts.ClassLikeDeclaration,
                ):
                    | { classNode: ts.ClassLikeDeclaration }
                    | { external: true }
                    | null => {
                    const [extended] = getHeritageTypes(
                        classNode,
                        ts.SyntaxKind.ExtendsKeyword,
                    );

                    if (!extended) {
                        return null;
                    }

                    let symbol = checker.getSymbolAtLocation(
                        extended.expression,
                    );

                    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
                        symbol = checker.getAliasedSymbol(symbol);
                    }

                    const declaration =
                        symbol?.valueDeclaration ?? symbol?.declarations?.[0];

                    if (
                        declaration &&
                        ts.isClassLike(declaration) &&
                        isProjectFile(declaration.getSourceFile())
                    ) {
                        return { classNode: declaration };
                    }

                    return { external: true };
                };

                // The instance type of a class, for its base types.
                const getInstanceType = (
                    classNode: ts.ClassLikeDeclaration,
                ): ts.InterfaceType | null => {
                    const type = checker.getTypeAtLocation(classNode);

                    if (type.isClassOrInterface()) {
                        return type;
                    }

                    const [signature] = type.getConstructSignatures();
                    const instance = signature?.getReturnType();

                    return instance?.isClassOrInterface() ? instance : null;
                };

                // Whether a base class outside the project has this member.
                const externalBaseHasMember = (
                    classNode: ts.ClassLikeDeclaration,
                    name: string,
                    isStatic: boolean,
                ): boolean => {
                    if (isStatic) {
                        const [extended] = getHeritageTypes(
                            classNode,
                            ts.SyntaxKind.ExtendsKeyword,
                        );

                        return (
                            extended != null &&
                            checker
                                .getTypeAtLocation(extended.expression)
                                .getProperty(name) != null
                        );
                    }

                    const instanceType = getInstanceType(classNode);

                    return (
                        instanceType != null &&
                        checker
                            .getBaseTypes(instanceType)
                            .some((base) => base.getProperty(name) != null)
                    );
                };

                // The class's own declaration of a name: a member, or a
                // parameter property of the constructor.
                const findOwnMember = (
                    classNode: ts.ClassLikeDeclaration,
                    name: string,
                    isStatic: boolean,
                ): ts.Declaration | null => {
                    for (const member of classNode.members) {
                        if (
                            isClassMemberDeclaration(member) &&
                            getTsName(member) === name &&
                            isTsStatic(member) === isStatic
                        ) {
                            return member;
                        }

                        if (ts.isConstructorDeclaration(member) && !isStatic) {
                            for (const parameter of member.parameters) {
                                if (
                                    isTsParameterProperty(parameter) &&
                                    parameter.name.text === name
                                ) {
                                    return parameter;
                                }
                            }
                        }
                    }

                    return null;
                };

                const implementedNames = new Map<
                    ts.ClassLikeDeclaration,
                    Set<string>
                >();

                // The members of the interfaces in the class's `implements`
                // clause: an object typed with the interface is how they are
                // called, so they keep their names.
                const getImplementedNames = (
                    classNode: ts.ClassLikeDeclaration,
                ): Set<string> => {
                    let names = implementedNames.get(classNode);

                    if (!names) {
                        names = new Set();

                        for (const implemented of getHeritageTypes(
                            classNode,
                            ts.SyntaxKind.ImplementsKeyword,
                        )) {
                            for (const property of checker
                                .getTypeAtLocation(implemented)
                                .getProperties()) {
                                names.add(property.name);
                            }
                        }

                        implementedNames.set(classNode, names);
                    }

                    return names;
                };

                const memberDecisions = new Map<
                    ts.ClassLikeDeclaration,
                    Map<string, boolean | null>
                >();

                // Whether a member of a class is renamed. The topmost project
                // class that declares the name decides, so that an override
                // ends up under the same name as what it overrides. Null when
                // no class in the chain declares it.
                const decideMember = (
                    classNode: ts.ClassLikeDeclaration,
                    name: string,
                    isStatic: boolean,
                    seen = new Set<ts.ClassLikeDeclaration>(),
                ): boolean | null => {
                    const cacheKey = `${isStatic ? "static " : ""}${name}`;
                    let decisions = memberDecisions.get(classNode);

                    if (!decisions) {
                        decisions = new Map();
                        memberDecisions.set(classNode, decisions);
                    }

                    const cached = decisions.get(cacheKey);

                    if (cached !== undefined) {
                        return cached;
                    }

                    seen.add(classNode);

                    const decision = decideMemberUncached(
                        classNode,
                        name,
                        isStatic,
                        seen,
                    );

                    decisions.set(cacheKey, decision);

                    return decision;
                };

                const decideMemberUncached = (
                    classNode: ts.ClassLikeDeclaration,
                    name: string,
                    isStatic: boolean,
                    seen: Set<ts.ClassLikeDeclaration>,
                ): boolean | null => {
                    // A class from a package or a lib file: its code is not
                    // rewritten, so the members keep their names.
                    if (!isProjectFile(classNode.getSourceFile())) {
                        return false;
                    }

                    const base = getBaseClass(classNode);

                    if (base && "classNode" in base) {
                        if (!seen.has(base.classNode)) {
                            const inherited = decideMember(
                                base.classNode,
                                name,
                                isStatic,
                                seen,
                            );

                            if (inherited != null) {
                                return inherited;
                            }
                        }
                    } else if (
                        base &&
                        externalBaseHasMember(classNode, name, isStatic)
                    ) {
                        // `HTMLElement.focus`: the runtime and the library
                        // know it by this name.
                        return false;
                    }

                    const own = findOwnMember(classNode, name, isStatic);

                    if (!own) {
                        return null;
                    }

                    // In entry mode an implemented interface is linked to
                    // the class instead, see `buildAnalysis`.
                    if (
                        !entryMode &&
                        getImplementedNames(classNode).has(name)
                    ) {
                        return false;
                    }

                    return isRenamedMember(
                        name,
                        getAccessibility(own),
                        renamesPublicMembers(classNode, analysis) ||
                            isHiddenMember(classNode, own),
                    );
                };

                // In entry mode, a hidden member of a public class is
                // internal: a method always, a field only when no instance
                // of the class is enumerated, as its name shows there.
                const isHiddenMember = (
                    classNode: ts.ClassLikeDeclaration,
                    member: ts.Declaration,
                ): boolean => {
                    if (!analysis || !isHidden(member)) {
                        return false;
                    }

                    const isField =
                        ts.isPropertyDeclaration(member) ||
                        ts.isParameter(member);

                    return (
                        !isField ||
                        !analysis.enumeratedClasses.has(
                            getDeclarationKey(classNode),
                        )
                    );
                };

                // The decision about a declaration the checker resolved a
                // reference to: a class member, or something that is not one
                // (an interface member, a property of an object literal, a
                // declaration from a lib file), which is never renamed.
                const decideDeclaration = (
                    declaration: ts.Declaration,
                ): boolean => {
                    if (analysis) {
                        return decideInAnalysis(analysis, declaration);
                    }

                    if (
                        isClassMemberDeclaration(declaration) &&
                        ts.isClassLike(declaration.parent)
                    ) {
                        const name = getTsName(declaration);

                        return (
                            name != null &&
                            (decideMember(
                                declaration.parent,
                                name,
                                isTsStatic(declaration),
                            ) ??
                                false)
                        );
                    }

                    if (
                        ts.isParameter(declaration) &&
                        isTsParameterProperty(declaration) &&
                        ts.isConstructorDeclaration(declaration.parent) &&
                        ts.isClassLike(declaration.parent.parent)
                    ) {
                        return (
                            decideMember(
                                declaration.parent.parent,
                                declaration.name.text,
                                false,
                            ) ?? false
                        );
                    }

                    return false;
                };

                // Whether a member that a class declares itself is renamed.
                const decideClassMember = (
                    classNode: ts.ClassLikeDeclaration,
                    name: string,
                    isStatic: boolean,
                ): boolean => {
                    if (!analysis) {
                        return decideMember(classNode, name, isStatic) ?? false;
                    }

                    const own = findOwnMember(classNode, name, isStatic);

                    return own != null && decideInAnalysis(analysis, own);
                };

                // Whether the member that `object.x` refers to is renamed.
                // Through a union, every declaration must agree: a name that
                // is renamed in one class and kept in another cannot be
                // rewritten either way.
                const decideReference = (
                    nameNode: ts.Node,
                    name: string,
                ): boolean =>
                    decideDeclarations(
                        checker.getSymbolAtLocation(nameNode)?.declarations ??
                            [],
                        nameNode,
                        name,
                    );

                // Whether the member that a key of an object pattern takes
                // is renamed: `const { renderer } = this`. The type of the
                // destructured object tells which member that is.
                const decidePatternKey = (
                    objectType: ts.Type,
                    nameNode: ts.Node,
                    name: string,
                ): boolean => {
                    const property = objectType.getProperty(name);

                    return decideDeclarations(
                        property?.declarations ?? [],
                        nameNode,
                        name,
                    );
                };

                const decideDeclarations = (
                    declarations: ts.Declaration[],
                    nameNode: ts.Node,
                    name: string,
                ): boolean => {
                    const renamed = declarations.filter(decideDeclaration);

                    if (renamed.length === 0) {
                        return false;
                    }

                    if (renamed.length === declarations.length) {
                        return true;
                    }

                    const kept = declarations.find(
                        (declaration) => !renamed.includes(declaration),
                    );
                    const [first] = renamed;

                    if (!first || !kept) {
                        return false;
                    }

                    throw new Error(
                        `prefix-private-members: "${name}" at ${describeNode(nameNode)} refers to a member that is prefixed (declared at ${describeNode(first)}) and to one that is not (declared at ${describeNode(kept)}). Give the object one type, or exclude the member.`,
                    );
                };

                // -------------------------------------------------------
                // The public API and the flows of the whole program
                //
                // With `entry`, the properties of interfaces and object
                // types are renamed too, and those have no class to decide
                // for them: whatever is structurally assigned to an
                // interface must use the interface's names. So the whole
                // program is read once for the places where a value of one
                // type flows into another (an assignment, an argument, a
                // return, a cast, an override, an `implements`), and the
                // properties with the same name on both sides are put in one
                // group. A group is renamed when it has something to rename
                // (a property of an internal interface, a member that a
                // class renames) and nothing that has to keep its name: the
                // public API, a class member that is kept, a declaration
                // from a package or lib file, or a value that escapes to
                // where the names are read at runtime (`any`, `unknown`,
                // `object`, an index signature, `obj[key]`, `in`, `for in`).
                // The properties of an object literal go with their group.

                const KEPT = "\0kept";

                type Classification = "candidate" | "kept" | "neutral";

                const isProjectDeclaration = (node: ts.Node): boolean => {
                    const file = node.getSourceFile();

                    return isProjectFile(file) && !file.isDeclarationFile;
                };

                const hasProjectDeclaration = (symbol: ts.Symbol): boolean =>
                    (symbol.declarations ?? []).some(isProjectDeclaration);

                const isClassMember = (node: ts.Node): boolean =>
                    (isClassMemberDeclaration(node) &&
                        ts.isClassLike(node.parent)) ||
                    (ts.isParameter(node) &&
                        isTsParameterProperty(node) &&
                        ts.isConstructorDeclaration(node.parent));

                const getSignatureTypes = (
                    signature: ts.Signature,
                ): ts.Type[] => [
                    ...signature.parameters.map((parameter) =>
                        checker.getTypeOfSymbol(parameter),
                    ),
                    signature.getReturnType(),
                ];

                const findPublicApi = (
                    publicClasses: Set<string>,
                    publicProperties: Set<string>,
                ): void => {
                    const seen = new Set<ts.Type>();

                    const visitType = (type: ts.Type): void => {
                        if (seen.has(type)) {
                            return;
                        }

                        seen.add(type);

                        if (type.isUnionOrIntersection()) {
                            type.types.forEach(visitType);
                            return;
                        }

                        if (type.flags & ts.TypeFlags.TypeParameter) {
                            const constraint = type.getConstraint();

                            if (constraint) {
                                visitType(constraint);
                            }

                            return;
                        }

                        if (!(type.flags & ts.TypeFlags.Object)) {
                            return;
                        }

                        if (isTypeReference(type)) {
                            checker.getTypeArguments(type).forEach(visitType);
                        }

                        for (const declaration of type.getSymbol()
                            ?.declarations ?? []) {
                            if (
                                ts.isClassLike(declaration) &&
                                isProjectDeclaration(declaration)
                            ) {
                                publicClasses.add(
                                    getDeclarationKey(declaration),
                                );
                            }
                        }

                        if (type.isClassOrInterface()) {
                            checker.getBaseTypes(type).forEach(visitType);

                            // An implemented interface is how the class is
                            // called too.
                            for (const declaration of type.getSymbol()
                                ?.declarations ?? []) {
                                if (ts.isClassLike(declaration)) {
                                    for (const implemented of getHeritageTypes(
                                        declaration,
                                        ts.SyntaxKind.ImplementsKeyword,
                                    )) {
                                        visitType(
                                            checker.getTypeAtLocation(
                                                implemented,
                                            ),
                                        );
                                    }
                                }
                            }
                        }

                        for (const property of checker.getPropertiesOfType(
                            type,
                        )) {
                            const declarations = property.declarations ?? [];

                            if (
                                !declarations.some(isProjectDeclaration) ||
                                declarations.some(isPrivateOrProtected) ||
                                declarations.every(isHidden)
                            ) {
                                continue;
                            }

                            for (const declaration of declarations) {
                                publicProperties.add(
                                    getDeclarationKey(declaration),
                                );
                            }

                            visitType(checker.getTypeOfSymbol(property));
                        }

                        for (const signature of [
                            ...type.getCallSignatures(),
                            ...type.getConstructSignatures(),
                        ]) {
                            getSignatureTypes(signature).forEach(visitType);
                        }

                        for (const info of checker.getIndexInfosOfType(type)) {
                            visitType(info.type);
                        }
                    };

                    const visitSymbol = (symbol: ts.Symbol): void => {
                        if (symbol.flags & ts.SymbolFlags.Alias) {
                            symbol = checker.getAliasedSymbol(symbol);
                        }

                        if (symbol.flags & ts.SymbolFlags.Type) {
                            visitType(checker.getDeclaredTypeOfSymbol(symbol));
                        }

                        if (symbol.flags & ts.SymbolFlags.Value) {
                            visitType(checker.getTypeOfSymbol(symbol));
                        }
                    };

                    for (const entry of entries) {
                        const entryFile = program.getSourceFile(entry);
                        const moduleSymbol =
                            entryFile && checker.getSymbolAtLocation(entryFile);

                        if (!moduleSymbol) {
                            throw new Error(
                                `prefix-private-members: the entry ${entry} is not a module that TypeScript can load`,
                            );
                        }

                        checker
                            .getExportsOfModule(moduleSymbol)
                            .forEach(visitSymbol);
                    }

                    // What a project file adds to the globals, or to a
                    // package, is used outside the project too:
                    // `declare global { interface Window { init: ... } }`
                    // with `window.init = init` is how a script exposes
                    // its API, without exporting anything.
                    for (const file of program.getSourceFiles()) {
                        if (!isProjectFile(file) || file.isDeclarationFile) {
                            continue;
                        }

                        for (const statement of file.statements) {
                            if (
                                !ts.isModuleDeclaration(statement) ||
                                !(
                                    statement.flags &
                                        ts.NodeFlags.GlobalAugmentation ||
                                    ts.isStringLiteral(statement.name)
                                ) ||
                                !statement.body ||
                                !ts.isModuleBlock(statement.body)
                            ) {
                                continue;
                            }

                            for (const declaration of statement.body
                                .statements) {
                                const names = ts.isVariableStatement(
                                    declaration,
                                )
                                    ? declaration.declarationList.declarations.map(
                                          (variable) => variable.name,
                                      )
                                    : [
                                          ts.getNameOfDeclaration(
                                              declaration as ts.DeclarationStatement,
                                          ),
                                      ];

                                for (const name of names) {
                                    const symbol =
                                        name &&
                                        checker.getSymbolAtLocation(name);

                                    if (symbol) {
                                        visitSymbol(symbol);
                                    }
                                }
                            }
                        }
                    }
                };

                const buildAnalysis = (): Analysis => {
                    const result: Analysis = {
                        decisions: new Map(),
                        publicClasses: new Set(),
                        enumeratedClasses: new Set(),
                        publicProperties: new Set(),
                    };

                    findPublicApi(
                        result.publicClasses,
                        result.publicProperties,
                    );
                    // The class decisions below depend on the public classes.
                    analysis = result;

                    // Union-find over declaration keys.
                    const parents = new Map<string, string>([[KEPT, KEPT]]);
                    const nodes = new Map<string, ts.Node>();

                    const find = (key: string): string => {
                        let current = key;

                        while (parents.get(current) !== current) {
                            const parent = parents.get(current) ?? current;

                            parents.set(current, parents.get(parent) ?? parent);
                            current = parent;
                        }

                        return current;
                    };

                    const union = (a: string, b: string): void => {
                        const rootA = find(a);
                        const rootB = find(b);

                        if (rootA !== rootB) {
                            parents.set(rootA, rootB);
                        }
                    };

                    const addNode = (node: ts.Node): string => {
                        const key = getDeclarationKey(node);

                        if (!parents.has(key)) {
                            parents.set(key, key);
                            nodes.set(key, node);
                        }

                        return key;
                    };

                    // One group for all declarations of a symbol: a getter
                    // and its setter, the members of a union. A symbol
                    // without declarations (a mapped type over string
                    // literals) has names fixed at runtime.
                    const addSymbol = (symbol: ts.Symbol): string => {
                        const declarations = symbol.declarations ?? [];
                        const [first, ...rest] = declarations;

                        if (!first) {
                            return KEPT;
                        }

                        const key = addNode(first);

                        for (const declaration of rest) {
                            union(key, addNode(declaration));
                        }

                        return key;
                    };

                    const escaped = new Set<ts.Type>();

                    // The type parameters of generic functions whose values
                    // escape in the body: `JSON.stringify(value: T)`,
                    // `JSON.parse(text) as T`. What a call passes in or gets
                    // out in their place escapes too, see `escapeGenericCalls`.
                    const escapingTypeParameters = new Set<ts.Type>();

                    // An enumerated instance shows the fields of its base
                    // classes too.
                    const markEnumerated = (
                        classNode: ts.ClassLikeDeclaration,
                    ): void => {
                        const key = getDeclarationKey(classNode);

                        if (result.enumeratedClasses.has(key)) {
                            return;
                        }

                        result.enumeratedClasses.add(key);

                        const base = getBaseClass(classNode);

                        if (base && "classNode" in base) {
                            markEnumerated(base.classNode);
                        }
                    };

                    // A value whose names are read at runtime: the
                    // properties of its type keep their names, deeply. The
                    // members of a class are left to the class.
                    const escape = (type: ts.Type): void => {
                        if (escaped.has(type)) {
                            return;
                        }

                        escaped.add(type);

                        for (const part of flattenUnion(type)) {
                            if (part.flags & ts.TypeFlags.TypeParameter) {
                                escapingTypeParameters.add(part);

                                // `this` in a class, or `T extends Entry`:
                                // what it stands for escapes too.
                                const constraint = part.getConstraint();

                                if (constraint) {
                                    escape(constraint);
                                }

                                continue;
                            }

                            const symbol = part.getSymbol();

                            if (symbol && symbol.flags & ts.SymbolFlags.Class) {
                                symbol.declarations
                                    ?.filter(ts.isClassLike)
                                    .forEach(markEnumerated);
                                continue;
                            }

                            if (!isObjectLike(part)) {
                                continue;
                            }

                            if (isTypeReference(part)) {
                                checker.getTypeArguments(part).forEach(escape);
                            }

                            // `{ [key: string]: Entry }`, as from
                            // `Object.fromEntries`: the values escape too.
                            for (const info of checker.getIndexInfosOfType(
                                part,
                            )) {
                                escape(info.type);
                            }

                            for (const property of checker.getPropertiesOfType(
                                part,
                            )) {
                                escapeProperty(property);
                            }
                        }
                    };

                    const escapeProperty = (property: ts.Symbol): void => {
                        if (
                            !hasProjectDeclaration(property) ||
                            (property.declarations ?? []).some(isClassMember)
                        ) {
                            return;
                        }

                        union(addSymbol(property), KEPT);
                        escape(checker.getTypeOfSymbol(property));
                    };

                    // The names that a key can be, when its type tells:
                    // `"kind"`, or a variable of a string literal type.
                    const getLiteralNames = (
                        key: ts.Expression,
                    ): null | string[] => {
                        const parts = flattenUnion(
                            checker.getTypeAtLocation(key),
                        );

                        return parts.every((part) => part.isStringLiteral())
                            ? parts.map((part) => part.value)
                            : null;
                    };

                    // `"kind" in value`: only this name is read at runtime,
                    // so the other properties can still be renamed. The value
                    // of the property is not read.
                    const escapeName = (type: ts.Type, name: string): void => {
                        for (const part of flattenUnion(type)) {
                            // What a generic function is called with may have
                            // the property while the constraint has not.
                            if (part.flags & ts.TypeFlags.TypeParameter) {
                                escape(part);
                                continue;
                            }

                            const property = checker.getPropertyOfType(
                                part,
                                name,
                            );

                            // A class member too: `"request" in error`.
                            if (property && hasProjectDeclaration(property)) {
                                union(addSymbol(property), KEPT);
                            }
                        }
                    };

                    const linked = new Map<ts.Type, Set<ts.Type>>();

                    // A value of type `source` flows into `target`.
                    const link = (
                        source: ts.Type,
                        target: ts.Type,
                        depth = 0,
                    ): void => {
                        if (source === target || depth > 10) {
                            return;
                        }

                        let targets = linked.get(source);

                        if (!targets) {
                            targets = new Set();
                            linked.set(source, targets);
                        }

                        if (targets.has(target)) {
                            return;
                        }

                        targets.add(target);

                        const untyped = ts.TypeFlags.Any | ts.TypeFlags.Unknown;

                        if (target.flags & untyped) {
                            escape(source);
                            return;
                        }

                        if (source.flags & untyped) {
                            escape(target);
                            return;
                        }

                        for (const sourcePart of flattenUnion(source)) {
                            // `this` in a class is a type parameter, as is a
                            // generic `T`: what flows is its constraint, the
                            // class for `this`. Without one, the shape of the
                            // value is unknown.
                            if (sourcePart.flags & ts.TypeFlags.TypeParameter) {
                                const constraint = sourcePart.getConstraint();

                                if (constraint) {
                                    link(constraint, target, depth + 1);
                                } else {
                                    escape(target);
                                }

                                continue;
                            }

                            for (const targetPart of flattenUnion(target)) {
                                linkParts(sourcePart, targetPart, depth);
                            }
                        }
                    };

                    const linkParts = (
                        source: ts.Type,
                        target: ts.Type,
                        depth: number,
                    ): void => {
                        if (source === target) {
                            return;
                        }

                        if (
                            target.flags &
                            (ts.TypeFlags.TypeParameter |
                                ts.TypeFlags.NonPrimitive)
                        ) {
                            escape(source);
                            return;
                        }

                        if (!isObjectLike(source) || !isObjectLike(target)) {
                            return;
                        }

                        const targetProperties =
                            checker.getPropertiesOfType(target);
                        const indexInfos = checker.getIndexInfosOfType(target);
                        const callSignatures = target.getCallSignatures();

                        if (
                            targetProperties.length === 0 &&
                            indexInfos.length === 0 &&
                            callSignatures.length === 0 &&
                            target.getConstructSignatures().length === 0
                        ) {
                            // `{}`: anything goes in, names unknown.
                            escape(source);
                            return;
                        }

                        if (indexInfos.length > 0) {
                            for (const property of checker.getPropertiesOfType(
                                source,
                            )) {
                                if (!target.getProperty(property.name)) {
                                    escapeProperty(property);
                                }
                            }
                        }

                        for (const targetProperty of targetProperties) {
                            const sourceProperty = checker.getPropertyOfType(
                                source,
                                targetProperty.name,
                            );

                            if (
                                !sourceProperty ||
                                (!hasProjectDeclaration(sourceProperty) &&
                                    !hasProjectDeclaration(targetProperty))
                            ) {
                                continue;
                            }

                            union(
                                addSymbol(sourceProperty),
                                addSymbol(targetProperty),
                            );
                            link(
                                checker.getTypeOfSymbol(sourceProperty),
                                checker.getTypeOfSymbol(targetProperty),
                                depth + 1,
                            );
                        }

                        if (
                            isTypeReference(source) &&
                            isTypeReference(target) &&
                            source.target === target.target
                        ) {
                            const sourceArguments =
                                checker.getTypeArguments(source);

                            checker
                                .getTypeArguments(target)
                                .forEach((argument, i) => {
                                    const sourceArgument = sourceArguments[i];

                                    if (sourceArgument) {
                                        link(
                                            sourceArgument,
                                            argument,
                                            depth + 1,
                                        );
                                    }
                                });
                        }

                        const [sourceSignature] = source.getCallSignatures();
                        const [targetSignature] = callSignatures;

                        if (sourceSignature && targetSignature) {
                            const sourceParameters = sourceSignature.parameters;

                            targetSignature.parameters.forEach(
                                (targetParameter, i) => {
                                    const sourceParameter = sourceParameters[i];

                                    if (sourceParameter) {
                                        // A parameter flows the other way.
                                        link(
                                            checker.getTypeOfSymbol(
                                                targetParameter,
                                            ),
                                            checker.getTypeOfSymbol(
                                                sourceParameter,
                                            ),
                                            depth + 1,
                                        );
                                    }
                                },
                            );

                            link(
                                sourceSignature.getReturnType(),
                                targetSignature.getReturnType(),
                                depth + 1,
                            );
                        }
                    };

                    const linkContextual = (expression: ts.Expression) => {
                        const contextual =
                            checker.getContextualType(expression);

                        if (contextual) {
                            link(
                                checker.getTypeAtLocation(expression),
                                contextual,
                            );
                        }
                    };

                    // A member and the same member of a base class or an
                    // implemented interface are one group.
                    const linkClass = (
                        classNode: ts.ClassLikeDeclaration,
                    ): void => {
                        const instanceType = getInstanceType(classNode);
                        const implementedTypes = getHeritageTypes(
                            classNode,
                            ts.SyntaxKind.ImplementsKeyword,
                        ).map((implemented) =>
                            checker.getTypeAtLocation(implemented),
                        );
                        const constructorNode = classNode.members.find(
                            ts.isConstructorDeclaration,
                        );
                        const members: ts.Declaration[] = [
                            ...classNode.members.filter(
                                isClassMemberDeclaration,
                            ),
                            ...(constructorNode?.parameters.filter(
                                isTsParameterProperty,
                            ) ?? []),
                        ];

                        for (const member of members) {
                            const name = getTsName(member);
                            const symbol =
                                name == null
                                    ? undefined
                                    : checker.getSymbolAtLocation(
                                          ts.getNameOfDeclaration(
                                              member,
                                          ) as ts.Node,
                                      );

                            if (name == null || !symbol) {
                                continue;
                            }

                            const key = addSymbol(symbol);
                            const isStatic = isTsStatic(member);
                            const others: ts.Symbol[] = [];

                            if (instanceType && !isStatic) {
                                for (const base of checker.getBaseTypes(
                                    instanceType,
                                )) {
                                    const property = base.getProperty(name);

                                    if (property) {
                                        others.push(property);
                                    }
                                }
                            }

                            if (!isStatic) {
                                for (const implemented of implementedTypes) {
                                    const property =
                                        implemented.getProperty(name);

                                    if (property) {
                                        others.push(property);
                                    }
                                }
                            }

                            for (const other of others) {
                                union(key, addSymbol(other));
                                link(
                                    checker.getTypeOfSymbol(symbol),
                                    checker.getTypeOfSymbol(other),
                                );
                            }
                        }
                    };

                    const linkInterface = (
                        node: ts.InterfaceDeclaration,
                    ): void => {
                        const type = checker.getTypeAtLocation(node);

                        if (!type.isClassOrInterface()) {
                            return;
                        }

                        for (const member of node.members) {
                            const name = getTsName(member);

                            if (name == null) {
                                continue;
                            }

                            const own = type.getProperty(name);

                            for (const base of checker.getBaseTypes(type)) {
                                const property = base.getProperty(name);

                                if (own && property && own !== property) {
                                    union(addSymbol(own), addSymbol(property));
                                    link(
                                        checker.getTypeOfSymbol(own),
                                        checker.getTypeOfSymbol(property),
                                    );
                                }
                            }
                        }
                    };

                    const calls: (ts.CallExpression | ts.NewExpression)[] = [];
                    const instantiations: ts.ExpressionWithTypeArguments[] = [];

                    // Whether a type is, or holds, a type parameter whose
                    // values escape: `T`, `T[]`, `T | null`, `Box<T>`.
                    const holdsEscapingTypeParameter = (
                        type: ts.Type,
                        depth = 0,
                    ): boolean => {
                        if (escapingTypeParameters.has(type)) {
                            return true;
                        }

                        if (depth > 3) {
                            return false;
                        }

                        if (type.isUnionOrIntersection()) {
                            return type.types.some((part) =>
                                holdsEscapingTypeParameter(part, depth + 1),
                            );
                        }

                        return (
                            isTypeReference(type) &&
                            checker
                                .getTypeArguments(type)
                                .some((argument) =>
                                    holdsEscapingTypeParameter(
                                        argument,
                                        depth + 1,
                                    ),
                                )
                        );
                    };

                    // At a call, the instantiated signature no longer shows
                    // the type parameters: the declared one does. Escaping
                    // can spread from one generic function to the next, so
                    // this repeats until nothing new escapes.
                    const escapeGenericCalls = (): void => {
                        let count = -1;

                        while (count !== escapingTypeParameters.size) {
                            count = escapingTypeParameters.size;

                            for (const call of calls) {
                                const declaration =
                                    checker.getResolvedSignature(
                                        call,
                                    )?.declaration;

                                // Not only generic functions: a method of a
                                // generic class has its class's parameters.
                                if (
                                    declaration == null ||
                                    ts.isJSDocSignature(declaration) ||
                                    !isProjectDeclaration(declaration)
                                ) {
                                    continue;
                                }

                                const signature =
                                    checker.getSignatureFromDeclaration(
                                        declaration,
                                    );

                                if (!signature) {
                                    continue;
                                }

                                signature.parameters.forEach(
                                    (parameter, index) => {
                                        const argument =
                                            call.arguments?.[index];

                                        if (
                                            argument &&
                                            holdsEscapingTypeParameter(
                                                checker.getTypeOfSymbol(
                                                    parameter,
                                                ),
                                            )
                                        ) {
                                            escape(
                                                checker.getTypeAtLocation(
                                                    argument,
                                                ),
                                            );
                                        }
                                    },
                                );

                                if (
                                    holdsEscapingTypeParameter(
                                        signature.getReturnType(),
                                    )
                                ) {
                                    escape(checker.getTypeAtLocation(call));
                                }
                            }

                            // A generic function passed on with type
                            // arguments, `then(getJson<Data>)`, is called
                            // elsewhere: its instantiated signature says
                            // what goes in and comes out.
                            for (const instantiation of instantiations) {
                                const declared = checker
                                    .getTypeAtLocation(instantiation.expression)
                                    .getCallSignatures();
                                const instantiated = checker
                                    .getTypeAtLocation(instantiation)
                                    .getCallSignatures();

                                declared.forEach((generic, index) => {
                                    const { declaration } = generic;
                                    const actual = instantiated[index];

                                    if (
                                        declaration == null ||
                                        actual == null ||
                                        ts.isJSDocSignature(declaration) ||
                                        !isProjectDeclaration(declaration)
                                    ) {
                                        return;
                                    }

                                    const signature =
                                        checker.getSignatureFromDeclaration(
                                            declaration,
                                        );

                                    if (!signature) {
                                        return;
                                    }

                                    signature.parameters.forEach(
                                        (parameter, parameterIndex) => {
                                            const actualParameter =
                                                actual.parameters[
                                                    parameterIndex
                                                ];

                                            if (
                                                actualParameter &&
                                                holdsEscapingTypeParameter(
                                                    checker.getTypeOfSymbol(
                                                        parameter,
                                                    ),
                                                )
                                            ) {
                                                escape(
                                                    checker.getTypeOfSymbol(
                                                        actualParameter,
                                                    ),
                                                );
                                            }
                                        },
                                    );

                                    if (
                                        holdsEscapingTypeParameter(
                                            signature.getReturnType(),
                                        )
                                    ) {
                                        escape(actual.getReturnType());
                                    }
                                });
                            }
                        }
                    };

                    const assignmentOperators = new Set([
                        ts.SyntaxKind.AmpersandAmpersandEqualsToken,
                        ts.SyntaxKind.BarBarEqualsToken,
                        ts.SyntaxKind.EqualsToken,
                        ts.SyntaxKind.QuestionQuestionEqualsToken,
                    ]);

                    const visit = (node: ts.Node): void => {
                        if (isCallLike(node)) {
                            calls.push(node);

                            for (const argument of node.arguments ?? []) {
                                if (!ts.isSpreadElement(argument)) {
                                    linkContextual(argument);
                                }
                            }
                        } else if (
                            (ts.isVariableDeclaration(node) ||
                                ts.isPropertyDeclaration(node) ||
                                ts.isParameter(node)) &&
                            node.initializer
                        ) {
                            // Without a type, the only context is what a
                            // binding pattern implies, whose keys follow the
                            // initializer anyway.
                            if (node.type) {
                                linkContextual(node.initializer);
                            }
                        } else if (ts.isBinaryExpression(node)) {
                            const operator = node.operatorToken.kind;

                            if (assignmentOperators.has(operator)) {
                                link(
                                    checker.getTypeAtLocation(node.right),
                                    checker.getTypeAtLocation(node.left),
                                );
                            } else if (operator === ts.SyntaxKind.InKeyword) {
                                const names = getLiteralNames(node.left);
                                const type = checker.getTypeAtLocation(
                                    node.right,
                                );

                                if (names) {
                                    for (const name of names) {
                                        escapeName(type, name);
                                    }
                                } else {
                                    escape(type);
                                }
                            }
                        } else if (
                            ts.isReturnStatement(node) &&
                            node.expression
                        ) {
                            linkContextual(node.expression);
                        } else if (
                            ts.isArrowFunction(node) &&
                            !ts.isBlock(node.body)
                        ) {
                            linkContextual(node.body);
                        } else if (
                            ts.isAsExpression(node) ||
                            ts.isTypeAssertionExpression(node) ||
                            ts.isSatisfiesExpression(node)
                        ) {
                            if (!ts.isConstTypeReference(node.type)) {
                                link(
                                    checker.getTypeAtLocation(node.expression),
                                    checker.getTypeFromTypeNode(node.type),
                                );
                            }
                        } else if (ts.isElementAccessExpression(node)) {
                            const argumentType = checker.getTypeAtLocation(
                                node.argumentExpression,
                            );

                            if (
                                !(argumentType.flags & ts.TypeFlags.NumberLike)
                            ) {
                                escape(
                                    checker.getTypeAtLocation(node.expression),
                                );
                            }
                        } else if (ts.isForInStatement(node)) {
                            escape(checker.getTypeAtLocation(node.expression));
                        } else if (ts.isPropertyAccessExpression(node)) {
                            const symbol = checker.getSymbolAtLocation(
                                node.name,
                            );

                            if (symbol) {
                                addSymbol(symbol);
                            }
                        } else if (ts.isObjectBindingPattern(node)) {
                            const type = checker.getTypeAtLocation(node);

                            for (const name of getTsPatternKeys(node)) {
                                const property = type.getProperty(name);

                                if (property) {
                                    addSymbol(property);
                                }
                            }
                        } else if (ts.isClassLike(node)) {
                            linkClass(node);
                        } else if (ts.isInterfaceDeclaration(node)) {
                            linkInterface(node);
                        } else if (
                            ts.isExpressionWithTypeArguments(node) &&
                            !ts.isHeritageClause(node.parent)
                        ) {
                            instantiations.push(node);
                        }

                        ts.forEachChild(node, visit);
                    };

                    for (const file of program.getSourceFiles()) {
                        if (isProjectFile(file) && !file.isDeclarationFile) {
                            visit(file);
                        }
                    }

                    escapeGenericCalls();

                    // Decide per group.
                    const candidates = new Set<string>();
                    const kept = new Set<string>([find(KEPT)]);

                    for (const [key, node] of nodes) {
                        const classification = classify(result, node, key);
                        const root = find(key);

                        if (classification === "candidate") {
                            candidates.add(root);
                        } else if (classification === "kept") {
                            kept.add(root);
                        }
                    }

                    for (const key of nodes.keys()) {
                        const root = find(key);

                        result.decisions.set(
                            key,
                            candidates.has(root) && !kept.has(root),
                        );
                    }

                    return result;
                };

                // What a property declaration brings to its group.
                const classify = (
                    result: Analysis,
                    node: ts.Node,
                    key: string,
                ): Classification => {
                    if (result.publicProperties.has(key)) {
                        return "kept";
                    }

                    if (!isProjectDeclaration(node)) {
                        return "kept";
                    }

                    const name = getTsName(node);

                    if (name == null) {
                        return "kept";
                    }

                    if (getNewName(name) == null) {
                        // Already prefixed: renamed by hand everywhere.
                        return "neutral";
                    }

                    if (
                        PROTOCOL_MEMBERS.has(name) ||
                        excludeMembers.has(name)
                    ) {
                        return "kept";
                    }

                    if (
                        isClassMemberDeclaration(node) &&
                        ts.isClassLike(node.parent)
                    ) {
                        return decideMember(node.parent, name, isTsStatic(node))
                            ? "candidate"
                            : "kept";
                    }

                    if (
                        ts.isParameter(node) &&
                        isTsParameterProperty(node) &&
                        ts.isConstructorDeclaration(node.parent) &&
                        ts.isClassLike(node.parent.parent)
                    ) {
                        return decideMember(node.parent.parent, name, false)
                            ? "candidate"
                            : "kept";
                    }

                    if (
                        (ts.isPropertySignature(node) ||
                            ts.isMethodSignature(node)) &&
                        (ts.isInterfaceDeclaration(node.parent) ||
                            ts.isTypeLiteralNode(node.parent))
                    ) {
                        return "candidate";
                    }

                    // The keys of an object literal or binding pattern
                    // follow their group.
                    if (
                        ts.isObjectLiteralExpression(node.parent) ||
                        ts.isBindingElement(node)
                    ) {
                        return "neutral";
                    }

                    return "kept";
                };

                // The decision about a declaration in entry mode. One that
                // never took part in a flow decides alone.
                const decideInAnalysis = (
                    result: Analysis,
                    declaration: ts.Node,
                ): boolean => {
                    const key = getDeclarationKey(declaration);
                    const decision = result.decisions.get(key);

                    if (decision != null) {
                        return decision;
                    }

                    return classify(result, declaration, key) === "candidate";
                };

                // The analysis is kept per project as long as no project
                // file changes.
                const getAnalysis = (): Analysis => {
                    const hash = crypto.createHash("sha1");

                    for (const file of program.getSourceFiles()) {
                        if (isProjectFile(file)) {
                            hash.update(file.fileName);
                            hash.update("\0");
                            hash.update(file.text);
                            hash.update("\0");
                        }
                    }

                    const signature = hash.digest("hex");

                    if (project.analysis?.signature === signature) {
                        return project.analysis.result;
                    }

                    const result = buildAnalysis();

                    project.analysis = { result, signature };

                    return result;
                };

                // -------------------------------------------------------
                // Deciding about the keys of object parameters

                interface KeysDecision {
                    /** Per parameter, the keys of its object pattern. */
                    parameterKeys: (null | string[])[] | null;
                    renamed: boolean;
                }

                const NO_KEYS: KeysDecision = {
                    parameterKeys: null,
                    renamed: false,
                };

                // Whether the keys of a constructor's object parameters are
                // renamed: the constructor follows the public members.
                const decideConstructorKeys = (
                    constructor: ts.ConstructorDeclaration,
                ): boolean =>
                    ts.isClassLike(constructor.parent) &&
                    isProjectFile(constructor.getSourceFile()) &&
                    isRenamedMember(
                        CONSTRUCTOR,
                        getAccessibility(constructor),
                        renamesPublicMembers(constructor.parent, analysis),
                    );

                const getParameterKeys = (
                    declaration: ts.SignatureDeclaration,
                ): (null | string[])[] | null =>
                    entryMode
                        ? getUntypedParameterKeys(declaration)
                        : getTsParameterKeys(declaration);

                const functionDecisions = new Map<FunctionLike, KeysDecision>();

                // The decision about a function, in whatever file it lives.
                const decideFunction = (fn: FunctionLike): KeysDecision => {
                    let decision = functionDecisions.get(fn);

                    if (!decision) {
                        decision = decideFunctionUncached(fn);
                        functionDecisions.set(fn, decision);
                    }

                    return decision;
                };

                const decideFunctionUncached = (
                    fn: FunctionLike,
                ): KeysDecision => {
                    const parameterKeys = getParameterKeys(fn);
                    const name = getFunctionName(fn);

                    const file = fn.getSourceFile();

                    if (
                        parameterKeys == null ||
                        name == null ||
                        excludeFunctions.has(name) ||
                        !isProjectFile(file)
                    ) {
                        return { parameterKeys, renamed: false };
                    }

                    const use = analyzeFunctionUse(fn, name, file);

                    return {
                        parameterKeys,
                        renamed:
                            use.safe &&
                            (!use.exported ||
                                hasPrivateParameterTypes(fn, file)),
                    };
                };

                // The decision about the keys of what a call reaches: a
                // method, a constructor or a function, as the checker
                // resolves it.
                const decideCallKeys = (
                    call: ts.CallExpression | ts.NewExpression,
                ): KeysDecision => {
                    const declaration =
                        checker.getResolvedSignature(call)?.declaration;

                    if (
                        declaration == null ||
                        ts.isJSDocSignature(declaration)
                    ) {
                        return NO_KEYS;
                    }

                    if (ts.isConstructorDeclaration(declaration)) {
                        return {
                            parameterKeys: getParameterKeys(declaration),
                            renamed: decideConstructorKeys(declaration),
                        };
                    }

                    if (
                        ts.isMethodDeclaration(declaration) &&
                        ts.isClassLike(declaration.parent)
                    ) {
                        const name = getTsName(declaration);

                        return {
                            parameterKeys: getParameterKeys(declaration),
                            renamed:
                                name != null &&
                                decideClassMember(
                                    declaration.parent,
                                    name,
                                    isTsStatic(declaration),
                                ),
                        };
                    }

                    if (isFunctionLike(declaration)) {
                        return decideFunction(declaration);
                    }

                    return NO_KEYS;
                };

                // Renames the keys of the object literals passed to a call,
                // going by the keys of the object patterns among the
                // parameters of what it reaches. An object that is not a
                // literal cannot follow the parameter, and the call would
                // break: that is an error to fix in the source or the options.
                const renameArgumentKeys = (
                    callArguments: t.Node[],
                    decision: KeysDecision,
                    describe: () => string,
                ): void => {
                    if (!decision.renamed) {
                        return;
                    }

                    decision.parameterKeys?.forEach((keys, index) => {
                        const argument = callArguments[index];

                        if (keys == null || argument == null) {
                            return;
                        }

                        if (isPlainObjectLiteral(argument)) {
                            renameObjectKeys(
                                argument as t.ObjectExpression,
                                keys,
                            );
                        } else {
                            throw new Error(
                                `prefix-private-members: ${describe()} passes an object that is not a literal to a parameter whose keys are prefixed (${keys.join(", ")}). Pass an object literal, or exclude the class, member or function.`,
                            );
                        }
                    });
                };

                // Where a call is, for an error message.
                const describeCall = (node: t.Node, callee: string): string =>
                    `${callee} at ${filename}:${node.loc?.start.line ?? "?"}`;

                // -------------------------------------------------------
                // Rewriting
                //
                // Everything is decided on the file as written, then changed
                // in one go: the TypeScript AST is never touched, so the
                // order does not matter for the decisions, but a renamed
                // parameter property is found in the constructor body by its
                // old name.

                const rewrites: (() => void)[] = [];

                const planClass = (classPath: NodePath<t.Class>): void => {
                    const classNode = findTsNode(
                        classPath.node,
                        ts.isClassLike,
                    );

                    if (!classNode) {
                        return;
                    }

                    for (const memberPath of classPath
                        .get("body")
                        .get("body")) {
                        const member = memberPath.node;

                        if (!isMemberNode(member)) {
                            continue;
                        }

                        if (isConstructor(member)) {
                            planConstructor(memberPath, classNode);
                            continue;
                        }

                        const key = getMemberKey(member);
                        const name = key == null ? null : getName(key);
                        const newName = name == null ? null : getNewName(name);

                        if (key == null || name == null || newName == null) {
                            continue;
                        }

                        if (
                            !decideClassMember(classNode, name, member.static)
                        ) {
                            continue;
                        }

                        rewrites.push(() => {
                            setName(key, newName);

                            if (prefixParameterKeys && isMethodNode(member)) {
                                renameParameterKeys(member);
                            }
                        });
                    }
                };

                const planConstructor = (
                    memberPath: NodePath<ClassBodyMember>,
                    classNode: ts.ClassLikeDeclaration,
                ): void => {
                    if (!memberPath.isClassMethod()) {
                        return;
                    }

                    const constructorPath = memberPath;
                    const member = constructorPath.node;

                    for (const parameterProperty of getParameterProperties(
                        member,
                    )) {
                        const identifier =
                            getParameterIdentifier(parameterProperty);
                        const name = getName(identifier);
                        const newName = name == null ? null : getNewName(name);

                        if (
                            name != null &&
                            newName != null &&
                            decideClassMember(classNode, name, false)
                        ) {
                            rewrites.push(() => {
                                renameParameter(
                                    constructorPath,
                                    identifier,
                                    name,
                                    newName,
                                );
                            });
                        }
                    }

                    if (
                        prefixParameterKeys &&
                        isRenamedMember(
                            CONSTRUCTOR,
                            member.accessibility ?? null,
                            renamesPublicMembers(classNode, analysis),
                        )
                    ) {
                        rewrites.push(() => {
                            renameParameterKeys(member);
                        });
                    }
                };

                const planFunction = (fn: NamedFunction): void => {
                    const tsFunction = findTsNode(fn, isFunctionLike);

                    if (tsFunction && decideFunction(tsFunction).renamed) {
                        rewrites.push(() => {
                            renameParameterKeys(fn);
                        });
                    }
                };

                const planMember = (path: NodePath<PropertyAccess>): void => {
                    const { property } = path.node;
                    const name = getPropertyName(path.node);
                    const newName = name == null ? null : getNewName(name);

                    if (name == null || newName == null) {
                        return;
                    }

                    const nameNode = findTsName(property);

                    if (
                        nameNode &&
                        ts.isPropertyAccessExpression(nameNode.parent) &&
                        decideReference(nameNode, name)
                    ) {
                        rewrites.push(() => {
                            setName(property, newName);
                        });
                    }
                };

                // The type of the object that a pattern destructures: a
                // binding pattern (`const { a } = this`) or the target of a
                // destructuring assignment (`({ a } = this)`).
                const getPatternObjectType = (
                    pattern: t.ObjectPattern,
                ): ts.Type | null => {
                    const bindingPattern =
                        findTsNode(pattern, ts.isObjectBindingPattern) ??
                        (pattern.start == null
                            ? undefined
                            : index.byStart
                                  .get(pattern.start)
                                  ?.find(ts.isObjectBindingPattern));

                    if (bindingPattern) {
                        return checker.getTypeAtLocation(bindingPattern);
                    }

                    const literal = findTsNode(
                        pattern,
                        ts.isObjectLiteralExpression,
                    );
                    const parent = literal?.parent;

                    if (
                        parent &&
                        ts.isBinaryExpression(parent) &&
                        parent.operatorToken.kind ===
                            ts.SyntaxKind.EqualsToken &&
                        parent.left === literal
                    ) {
                        return checker.getTypeAtLocation(parent.right);
                    }

                    return null;
                };

                const planPattern = (pattern: t.ObjectPattern): void => {
                    const objectType = getPatternObjectType(pattern);

                    if (!objectType) {
                        return;
                    }

                    const keys: string[] = [];

                    for (const property of pattern.properties) {
                        if (
                            property.type !== "ObjectProperty" ||
                            property.computed
                        ) {
                            continue;
                        }

                        const name = getName(property.key);
                        const nameNode = findTsName(property.key);

                        if (
                            name != null &&
                            nameNode != null &&
                            getNewName(name) != null &&
                            decidePatternKey(objectType, nameNode, name)
                        ) {
                            keys.push(name);
                        }
                    }

                    if (keys.length > 0) {
                        rewrites.push(() => {
                            renameObjectKeys(pattern, keys);
                        });
                    }
                };

                // The keys of an object literal, in entry mode: each goes
                // with the group of its property.
                const planObject = (object: t.ObjectExpression): void => {
                    const keys: string[] = [];

                    for (const property of object.properties) {
                        if (
                            (property.type !== "ObjectProperty" &&
                                property.type !== "ObjectMethod") ||
                            property.computed
                        ) {
                            continue;
                        }

                        const name = getName(property.key);
                        const nameNode = findTsName(property.key);
                        const declaration = nameNode?.parent;

                        if (
                            name != null &&
                            getNewName(name) != null &&
                            declaration != null &&
                            ts.isObjectLiteralElementLike(declaration) &&
                            declaration.name === nameNode &&
                            decideDeclaration(declaration)
                        ) {
                            keys.push(name);
                        }
                    }

                    if (keys.length > 0) {
                        rewrites.push(() => {
                            renameObjectKeys(object, keys);
                        });
                    }
                };

                const planCall = (
                    path: NodePath<
                        | t.CallExpression
                        | t.NewExpression
                        | t.OptionalCallExpression
                    >,
                ): void => {
                    const call = findTsNode(path.node, isCallLike);

                    if (!call) {
                        return;
                    }

                    const decision = decideCallKeys(call);

                    if (!decision.renamed) {
                        return;
                    }

                    const callNode = path.node;
                    const { callee } = callNode;
                    let calleeName: string;

                    if (callNode.type === "NewExpression") {
                        calleeName = `new ${getName(callee) ?? "?"}(...)`;
                    } else if (callee.type === "Super") {
                        calleeName = "super(...)";
                    } else if (
                        callee.type === "MemberExpression" ||
                        callee.type === "OptionalMemberExpression"
                    ) {
                        calleeName = `.${getPropertyName(callee) ?? "?"}(...)`;
                    } else {
                        calleeName = `${getName(callee) ?? "a call"}(...)`;
                    }

                    rewrites.push(() => {
                        renameArgumentKeys(callNode.arguments, decision, () =>
                            describeCall(callNode, calleeName),
                        );
                    });
                };

                if (entryMode) {
                    analysis = getAnalysis();
                }

                programPath.traverse({
                    Class: planClass,
                    "FunctionDeclaration|VariableDeclarator"(path) {
                        if (prefixParameterKeys) {
                            const fn = getDeclaredFunction(path.node);

                            if (fn) {
                                planFunction(fn);
                            }
                        }
                    },
                    "MemberExpression|OptionalMemberExpression"(path) {
                        planMember(path);
                    },
                    ObjectExpression(path) {
                        if (analysis) {
                            planObject(path.node);
                        }
                    },
                    ObjectPattern(path) {
                        planPattern(path.node);
                    },
                    "CallExpression|OptionalCallExpression|NewExpression"(
                        path,
                    ) {
                        if (prefixParameterKeys) {
                            planCall(path);
                        }
                    },
                });

                for (const rewrite of rewrites) {
                    rewrite();
                }
            },
        },
    };
}

# babel-plugin-prefix-private-members

Babel plugin that prefixes TypeScript `private` and `protected` class members
with `_`, and rewrites the references to them, using the TypeScript type
checker to find them.

Pair it with a minifier that mangles properties matching the prefix, and every
private member is renamed to a short name in the production bundle. The prefix
becomes a build step instead of a naming rule you have to follow by hand.

```ts
class Tree {
    private container: HTMLElement; //  ->  _container

    public open() {
        //  ->  open (untouched)
        this.render(); //  ->  this._render()
    }

    private render() {} //  ->  _render
}
```

## Install

```sh
pnpm add -D babel-plugin-prefix-private-members
```

Requires `@babel/core` 8, `typescript` 5 or newer and Node 20 or newer. The
package is ESM only.

## Usage

`babel.config.json`:

```json
{
    "presets": ["@babel/preset-typescript"],
    "plugins": ["prefix-private-members"]
}
```

Then let the minifier mangle the prefixed names. With terser, in
`rollup.config.mjs` or the terser options of your bundler:

```js
terser({
    mangle: {
        properties: { regex: /^_/ },
    },
});
```

The plugin must run while the TypeScript accessibility modifiers are still in
the AST, so put it in the same Babel pass as `@babel/preset-typescript` (plugins
run before presets, so the order above is right).

The plugin type checks each file together with the files it imports, with the
compiler options of the nearest `tsconfig.json`. One TypeScript program per
project is kept for the lifetime of the process, so a watch mode pays for the
type checker once.

## What gets renamed

- `private` and `protected` properties, methods, getters, setters, static
  members, abstract declarations and `accessor` fields.
- Parameter properties: `constructor(private element: HTMLElement)` renames the
  member and the parameter binding in the constructor body.
- References to the renamed members: `this.x`, `super.x`, and `node.x`
  wherever the type checker knows what `node` is, see
  [How references are found](#how-references-are-found).
- Keys of object patterns that destructure a class instance:
  `const { container } = this` becomes `const { _container: container } = this`,
  also in destructuring assignments and nested patterns.
- Members inherited from a base class: when a class extends a class declared
  in another project file, the private/protected member names of that class
  are renamed in the subclass too, recursively up the whole chain. The
  imports are resolved as the project's `tsconfig.json` says, `paths`
  included.

Not renamed: public members, members without a modifier, constructors, computed
keys, the methods of the built-in protocols (`toString`, `valueOf`, `toJSON`,
`then`, the custom element callbacks), the names in `excludeMembers`, members
that a base class from outside the project already has (`HTMLElement.focus`),
and anything already starting with the prefix. The plugin is idempotent, so it
is safe to run over source that is already prefixed by hand.

## Options

| Option                | Default                    | Description                                                                                          |
| --------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `prefix`              | `"_"`                      | Prefix to add.                                                                                       |
| `accessibility`       | `["private", "protected"]` | Which modifiers to rename.                                                                           |
| `root`                | `process.cwd()`            | Where the `tsconfig.json` search starts, and what `aliases` are resolved against.                    |
| `tsconfig`            | nearest `tsconfig.json`    | The tsconfig to take the compiler options from, relative to `root`. `false` for built-in defaults.   |
| `aliases`             | `{}`                       | Import prefix to directory, added to the `paths` of the compiler options: `{ "app/": "./src/" }`.    |
| `entry`               | none                       | The library's entry module(s), relative to `root`: rename everything its exports do not reach.       |
| `prefixPublicMembers` | `false`                    | Also rename the public members of every class not in `excludeClasses`, see below.                    |
| `excludeClasses`      | `[]`                       | Classes whose public members keep their names.                                                       |
| `excludeMembers`      | `[]`                       | Member names that are never renamed, in any class.                                                   |
| `excludeFunctions`    | `[]`                       | Functions whose object parameter keys `prefixParameterKeys` leaves alone.                            |
| `includePackages`     | `[]`                       | Packages in `node_modules` to rename like project code, see below.                                   |
| `prefixParameterKeys` | `false`                    | Also rename the keys of object parameters of renamed methods, constructors and functions, see below. |

```json
{
    "plugins": [
        [
            "prefix-private-members",
            { "prefix": "$", "aliases": { "app/": "./src/" } }
        ]
    ]
}
```

## Prefixing public members

Inside a library, most classes are internal, and their public members are
public only to the other files of the library. `prefixPublicMembers: true`
renames those too, methods and properties alike, and `excludeClasses` lists
the classes whose public members are the actual API.

```json
{
    "plugins": [
        [
            "prefix-private-members",
            { "prefixPublicMembers": true, "excludeClasses": ["Tree"] }
        ]
    ]
}
```

```ts
export class Tree {
    public open() {} //  ->  open (Tree is excluded)
    private render() {} //  ->  _render
}

class Node {
    public element: HTMLElement; //  ->  _element
    public setParent(parent: Node) {} //  ->  _setParent
}
```

Every public member is renamed, with or without a `public` modifier: methods,
properties, getters and setters, statics and parameter properties. A subclass
follows its base classes: a member that is renamed in the base class is renamed
in the subclass too, and a public member that an excluded base class keeps
stays in the subclass as well, so overrides keep working.

A method that implements a member of an interface named in the class's
`implements` clause keeps its name too: an object typed with the interface is
how it is called. Methods called through an object whose type the checker does
not know (see below) need their class in `excludeClasses`, or their name in
`excludeMembers`.

## Renaming everything but the public API

`prefixPublicMembers` needs a list of the classes that are the API, and
leaves the properties of interfaces and object types alone. With `entry`, the
plugin works out the API itself: what the entry module exports, what the
project's files add to the globals (`declare global`) or to a package
(`declare module "pkg"`), and every type that those reach through their
members, parameters and return types. Everything else is renamed: the public members of the classes the API
does not reach, and the properties of the interfaces and object types it does
not reach, at their accesses, in object literals and in destructuring.

```json
{
    "plugins": [["prefix-private-members", { "entry": "src/index.ts" }]]
}
```

```ts
// src/index.ts
export interface Options {
    animate: boolean; //  ->  animate (exported)
}

interface HitArea {
    top: number; //  ->  _top
    node: Node; //  ->  _node
}

const area: HitArea = { top: 0, node }; //  ->  { _top: 0, _node: node }
```

`entry` implies `prefixPublicMembers`; `excludeClasses` and `excludeMembers`
still apply on top of it.

A public member tagged `@hidden` (TypeDoc) or `@internal` (TSDoc) is not part
of the API: it is public only so that the library's own files can use it, and
it is renamed like a member of an internal class.

```ts
export class Node {
    /** @hidden */
    public addNodeToIndex(node: Node): void {} //  ->  _addNodeToIndex
}
```

A hidden method is always renamed. A hidden field is renamed only when no
instance of the class is enumerated (`for ... in`, `Object.keys`, `obj[key]`,
passed to `unknown`), because there its name is visible at runtime. Constructors
are never affected: `new Node(...)` is how users create one, documented or not.
Code outside the library that uses a hidden member breaks, which is what the
tag says.

TypeScript types are structural, so an object can reach an interface without
being written as one: an object literal stored in a variable first, a class
instance, a `DOMRect` assigned to a `{ top, left }` interface. The plugin
therefore reads the whole program for every place where a value flows from one
type into another (an assignment, an argument, a return value, a callback, a
cast, an override, an `implements` clause), and gives the properties of the
same name on both sides the same decision. A property keeps its name when
anything it is linked to has to: the public API, a member that its class
keeps, a type from a package or a lib file, or a value whose names are read
at runtime. That last one covers a value that is passed or assigned to `any`,
`unknown`, `object`, `{}` or a type with an index signature
(`JSON.stringify(state)`, `Object.keys(flags)`,
`Record<string, unknown>`), a value read with `obj[key]`, one checked with
`key in obj`, and one iterated with `for ... in`. When the key is a literal,
`"kind" in obj`, only the property of that name is kept. An escape reaches the
values inside: the elements of an array, `Map`, `Set` or `Promise`, and the
values of an index signature (`JSON.stringify(Object.fromEntries(map))`). It
also goes through generics: when a generic function or class lets its `T`
escape (`<T>(value: T) => JSON.stringify(value)`,
`JSON.parse(text) as T`), every type passed in for that `T` keeps its names.

The plugin can't see a name written as a string that isn't an object
access, such as `key === "top"` for a `key: keyof HitArea` that is then used
elsewhere. Code like that needs the type exported, or the name in
`excludeMembers`.

Nor can it see data that leaves through the DOM. The `detail` of a
`CustomEvent` is read by whatever listens to the event, but to the type
checker it is just a `T` handed to a lib type:

```ts
interface UploadEventDetail {
    fileName: string; //  ->  _fileName, which breaks the listeners
}

form.dispatchEvent(new CustomEvent("addUpload", { detail }));
```

If the event is public API, export the type of its detail from the entry
module; a type-only export costs nothing in the bundle:

```ts
export type { UploadEventDetail } from "./events";
```

### Writing code that renames well

What `entry` saves depends on how the library's own classes talk to each
other. A helper class that takes a parameter object full of bound methods
and closures keeps paying for them after minification: the `bind` calls, the
closures and the object itself remain. Passing the class itself and its options
object is smaller, and the plugin renames what the helper uses of them:

```ts
// keyHandler.ts: not exported from the entry module.
// The helper says what it needs of the tree and of the options.
export interface KeyHandlerTree {
    focusNode(node: Node): void; //  ->  _focusNode
    getSelectedNode(): Node | null; //  ->  getSelectedNode (public API)
}

export type KeyHandlerOptions = Pick<TreeOptions, "multiSelect">;

export class KeyHandler {
    private options: KeyHandlerOptions; //  ->  _options
    private tree: KeyHandlerTree; //  ->  _tree

    constructor(tree: KeyHandlerTree, options: KeyHandlerOptions) {
        this.options = options;
        this.tree = tree;
    }
}

// index.ts: the entry module.
export class Tree {
    private keyHandler: KeyHandler;
    private options: TreeOptions;

    constructor(options: TreeOptions) {
        this.options = options;
        // Instead of new KeyHandler({ focusNode: this.focusNode.bind(this), ... })
        this.keyHandler = new KeyHandler(this, options);
    }

    /** @hidden */
    public focusNode(node: Node): void {} //  ->  _focusNode

    public getSelectedNode(): Node | null {
        return null;
    }
}
```

- The class passes `this`, typed as a small interface. The methods the helper
  calls become public, and `@hidden` when they aren't part of the API, so
  they are still renamed.
- The helper reads the options from the shared options object when it needs
  them, instead of copying them. The option names are public API anyway.
  A value that the helper must track itself, such as whether it added an
  event listener, stays a field of its own.
- A class with a few values takes them as plain arguments instead of a
  parameter object.

Properties that only exist on an object literal without a declared type are
never renamed, for example the object that a private method returns. Assign
fields directly, or give the object an interface.

On [tree-element](https://github.com/mbraak/tree-element), `entry` alone saved
1.7% of the minified bundle. With its classes rewired this way, the total was
7.4% minified and 9.5% gzipped.

## Prefixing the keys of object parameters

A method that takes its arguments as one object, `render({ node, level })`,
has keys a minifier cannot mangle either. `prefixParameterKeys: true` renames
the keys of the object pattern parameters of every renamed method, and the
keys of the object literals passed to it:

```ts
class Tree {
    public open(node: Node) {
        this.render({ node, level: 1 }); //  ->  this._render({ _node: node, _level: 1 })
    }

    private render({ node, level = 0 }: Params) {} //  ->  _render({ _node: node, _level: level = 0 })
}
```

Constructors follow the public members: the keys of a constructor's object
parameter are renamed when the class is not in `excludeClasses` and
`prefixPublicMembers` is on, or when the constructor is `private` or
`protected`. The literals passed to `super(...)` and to `new X(...)` are
rewritten as well, also when `X` is imported from another project file:

```ts
import MouseHandler from "./mouseHandler";

new MouseHandler({ element, onClick }); //  ->  new MouseHandler({ _element: element, _onClick: onClick })
```

Functions get the same treatment: a function declaration, or a variable
holding an arrow or function expression, has the keys of its object pattern
parameters renamed, along with the literals at its calls, whether the call is
in the same file or reaches it through an import. `excludeFunctions` lists the
functions that are public API.

A function only qualifies when the objects it receives are written at its
calls. In its own file, every use must be a direct call passing an object
literal without spread, so a function passed as a callback or called with a
variable keeps its keys. A function that is exported must also type its object
parameters with a type literal or an interface or alias that is not exported:
an object of an exported type, like the options a library user passes in, can
come from anywhere. A call from another file that still passes something other
than a literal to a prefixed parameter is a build error naming the call, since
the parameter has already been renamed in its own file; the same holds for
methods and constructors called with a variable.

```ts
const iterate = (tree: Node, { handleNode }: Options) => {}; //  ->  { _handleNode: handleNode }

iterate(tree, { handleNode }); //  ->  iterate(tree, { _handleNode: handleNode })
```

Only the literal written at the call is rewritten. An object built elsewhere
and passed as a variable, a spread, a nested object, or a parameter typed as
an object without destructuring (`params: Params` with `params.node`) is not
followed. Which method, constructor or function a call reaches is what the
type checker resolves it to.

With `entry`, a parameter with a type annotation (`{ node }: Params`) is left
to the type analysis instead: its keys are renamed when the properties of its
type are, at the pattern, at object literals, and through any object of that
type, a variable or another parameter included. So a typed parameter object can
be passed on as a whole, `super(params)` included, and only untyped patterns
still need a literal at the call.

## Renaming a bundled package

A package that is bundled with the project, and is not part of its public
API, can be renamed as well. List it in `includePackages`:

```json
{
    "plugins": [
        [
            "prefix-private-members",
            { "entry": "src/index.ts", "includePackages": ["uploader"] }
        ]
    ]
}
```

Its files are then treated like the project's own. That needs three things:

- The package ships its TypeScript source. Its JavaScript files are not
  renamed.
- TypeScript resolves the package to that source, instead of to its
  declaration files. Map it in the `tsconfig.json`; an import that resolves to
  something else is a build error.

    ```json
    {
        "compilerOptions": {
            "paths": { "uploader": ["./node_modules/uploader/src/index.ts"] }
        }
    }
    ```

- The bundler resolves the package to the same source, and Babel compiles it
  with this plugin: don't exclude the package along with the rest of
  `node_modules`.

The dependencies of the package are not included; list them too if they
qualify.

## JavaScript

JavaScript files work too, with the types that TypeScript finds in them. A
member is private when its JSDoc says so:

```js
class Tree {
    /** @private */
    render() {} //  ->  _render
}
```

**The code breaks where a type is missing.** A parameter without a type is
`any`, so a reference through it keeps its name while the member is renamed.
That is not a build error:

```js
const draw = (tree) => tree.render(); //  ->  tree.render(), which is gone

/** @param {Tree} tree */
const drawTyped = (tree) => tree.render(); //  ->  tree._render()
```

- With only `@private` and `@protected` members this is a small risk: most
  references to them go through `this`.
- Use `prefixPublicMembers` and `entry` only when the project passes `tsc` with
  `checkJs` and `strict`, which reports the parameters without a type.

A property that is only assigned in the constructor (`this.name = name`), and
not declared as a class field, keeps its name.

## How references are found

The plugin runs the TypeScript type checker over the file and the files it
imports, and asks it what every `object.x` refers to. A reference is rewritten
when it resolves to a member of a class in a project file, whatever the path
there: `this` and `super`, a typed variable or parameter, a union, a generic,
the result of a call, the element of an array, the parameter of a callback, a
destructured value, a cast.

```ts
class Node {
    public addChild(node: Node): void {
        node.setParent(this); //  ->  node._setParent(this)
        this.children.forEach((child) => child.render()); //  ->  child._render()
    }

    private setParent(parent: Node): void {}
    private render(): void {}
}
```

A reference is left alone when the checker does not know its type: an `any`,
an implicit any, an import that does not resolve, or `this` inside a nested
`function` that binds its own `this`. A reference through a union whose members
disagree, a class that renames the member and an interface that keeps it, is a
build error naming the reference: give the object one type, or exclude the
member.

The compiler options come from the nearest `tsconfig.json` above `root`, or
the one named by the `tsconfig` option, so module resolution, `paths` and
`lib` are the project's own. `tsconfig: false` uses built-in defaults: strict,
ESNext, bundler module resolution. Every file is treated as a module, as Babel
does, and `.js` files are included. Project files are the files that are not
in `node_modules`, except for `includePackages`, and not lib files; classes from packages are never renamed,
and neither are members inherited from them.

## Development

```sh
pnpm install
pnpm check     # lint, prettier, tsc, test, build
```

### Releasing

Add an entry to `CHANGELOG.md`, then bump the version and push the tag:

```sh
pnpm version minor    # or patch / major; commits and tags v<version>
git push --follow-tags
```

The `Publish` workflow runs on `v*` tags. It verifies that the tag matches
`package.json`, runs `pnpm check`, and publishes to npm using
[trusted publishing](https://docs.npmjs.com/trusted-publishers/), so no npm
token is stored in the repository.

## License

Apache-2.0

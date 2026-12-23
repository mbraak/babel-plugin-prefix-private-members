# Changelog

## Unreleased

- New option `includePackages`: packages in `node_modules` whose TypeScript
  source is bundled with the project and renamed like project code.
- With `entry`, `"key" in obj` keeps only the name `key`, instead of all
  property names of the type of `obj`.
- Fix: with `entry`, `"key" in instance` didn't keep the name of a class
  member, so the check failed after the member was renamed.
- Document how the plugin works on JavaScript files.

## 0.4.2

- Fix: with `entry`, what a project file adds to the globals
  (`declare global { interface Window { init: typeof init } }`) or to a
  package (`declare module "pkg"`) was renamed, so a script that exposes its
  API as `window.init = init` broke. These declarations are now part of the
  public API, along with the types they reach.
- Fix: with `entry`, a generic function passed on with type arguments,
  `.then(getJson<Data>)`, didn't let its escaping type parameter reach
  `Data`, so the properties of parsed JSON were renamed.

## 0.4.1

- Fix: with `entry`, a class that passes itself (`new Handler(this)`) to a
  parameter typed with an internal interface was not linked to that
  interface, because `this` in a class is a type parameter. The interface's
  properties were renamed on their own, also where the class keeps the name
  as public API, so `this.tree.getTree()` became `this.tree._getTree()`. A
  type parameter now flows as its constraint, and one without a constraint
  keeps the names of what it reaches.

## 0.4.0

- New option `entry`: the library's entry module(s). The plugin works out the
  public API from what they export and renames everything else: the public
  members of the classes the API doesn't reach (no `excludeClasses` list
  needed), and the properties of internal interfaces and object types, at
  their accesses, object literals and destructuring patterns. A property
  keeps its name when a value flows between it and something that must keep
  its name: the public API, a lib or package type, or `any`, `unknown`, an
  index signature, `obj[key]`, `in` or `for ... in`. That is followed into
  containers (`Map`, `Set`, `Promise`, index signatures) and through generic
  functions and classes: a type passed to a generic helper that serializes
  its `T` keeps its names.
- With `entry`, a public member tagged `@hidden` or `@internal` is renamed
  like a member of an internal class. A hidden field stays when instances of
  its class are enumerated, where its name is visible.
- With `entry`, the keys of a typed object parameter (`{ node }: Params`)
  follow the type analysis instead of `prefixParameterKeys`, so the object no
  longer has to be a literal at the call: `super(params)` and passing on a
  typed variable work.

## 0.3.1

- Fix: the members of a class declared in a package (a `.d.ts` in
  `node_modules`) were renamed at their call sites with
  `prefixPublicMembers`, while the package itself keeps the names:
  `upload.start()` became `upload._start()`. Members, constructors and
  functions declared outside the project are never renamed now.
- Fix: the keys of an object pattern that destructures a class instance are
  renamed along with the members: `const { container } = this` becomes
  `const { _container: container } = this`. Before, the key kept its name and
  the variable was `undefined`. Destructuring assignments and nested patterns
  are covered too.

## 0.3.0

- The plugin now asks the TypeScript type checker what every `object.x`
  refers to, instead of reading type annotations itself. References are
  rewritten through unions, generics, inferred types, callback parameters and
  anything else the checker can type. `typescript` is a peer dependency.
- The compiler options come from the project's tsconfig.json (`tsconfig`
  option), so module resolution and `paths` are the project's own. `aliases`
  is still accepted and added to `paths`.
- A member that a base class from outside the project already has
  (`HTMLElement.focus`) is no longer renamed. A method that implements a
  member of an interface from a package keeps its name too.
- A reference through a union whose members disagree about the renaming is a
  build error, naming the reference.
- Removed: the `memberAccess` option and the `prefix-private-members: all`
  file directive. Objects of a known type are followed as a matter of course,
  and a `<expr>.x` whose type is unknown is never renamed by name alone.

## 0.2.0

- `prefixPublicMembers` option: also rename the public members of every class,
  except the classes listed in `excludeClasses`.
- `prefixParameterKeys` option: also rename the keys of the object pattern
  parameters of renamed methods, constructors and functions, and of the
  object literals passed to them. `excludeFunctions` lists the functions to
  leave alone.
- A call that passes something other than an object literal to a prefixed
  parameter is a build error, naming the call.
- References through other objects are rewritten when the object's type is
  known from an annotation: typed members, parameters and variables, `new`,
  method and function return types, casts, arrays, destructured parameters
  typed by an interface, and type aliases, also across project files.
- A method that implements a member of an `implements` interface keeps its
  name, as do the methods of the built-in protocols such as `toString`.
- `excludeMembers` option: member names that are never renamed.
- Fix: members inherited from a base class declared in the same file were
  not renamed in the subclass.

## 0.1.0

- Initial release, extracted from the build of
  [tree-element](https://github.com/mbraak/tree-element).

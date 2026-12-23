import { transformSync } from "@babel/core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { Options } from "../src/index.js";

import prefixPrivateMembers from "../src/index.js";

const transform = (
    code: string,
    options: Options = {},
    filename = "test.ts",
): string => {
    const result = transformSync(code, {
        babelrc: false,
        configFile: false,
        filename,
        plugins: [[prefixPrivateMembers, { tsconfig: false, ...options }]],
        presets: [
            ["@babel/preset-typescript", { onlyRemoveTypeImports: true }],
        ],
        retainLines: false,
    });

    if (result?.code == null) {
        throw new Error("babel did not generate any code");
    }

    return result.code;
};

/**
 * Compiles one file of a small project on disk, so that the plugin can follow
 * the imports to the base classes.
 */
const transformProject = (
    files: Record<string, string>,
    entry: string,
    options: Options = {},
): string => {
    // The real path, as bundlers pass it: TypeScript resolves the symlinks of
    // files in node_modules, and the temporary directory of macOS is one.
    const directory = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "prefix-plugin-")),
    );

    for (const [name, content] of Object.entries(files)) {
        const file = path.join(directory, name);

        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }

    const entryFile = path.join(directory, entry);
    const code = transform(
        fs.readFileSync(entryFile, "utf8"),
        { root: directory, ...options },
        entryFile,
    );

    fs.rmSync(directory, { recursive: true });

    return code;
};

describe("prefix-private-members", () => {
    it("prefixes private methods and their this-references", () => {
        const code = transform(`
            class Tree {
                public open(): void {
                    this.render();
                }

                private render(): void {}
            }
        `);

        expect(code).toContain("open()");
        expect(code).toContain("this._render()");
        expect(code).toContain("_render()");
        expect(code).not.toContain("this.render()");
    });

    it("prefixes protected members", () => {
        const code = transform(`
            class ScrollParent {
                protected container: HTMLElement;

                protected scroll(): void {
                    this.container.scrollTop = 0;
                }
            }
        `);

        expect(code).toContain("_container");
        expect(code).toContain("this._container.scrollTop");
        expect(code).toContain("_scroll()");
    });

    it("leaves public members alone", () => {
        const code = transform(`
            class Tree {
                public element: HTMLElement;

                public open(): void {
                    this.element.focus();
                }
            }
        `);

        expect(code).not.toContain("_element");
        expect(code).not.toContain("_open");
    });

    it("leaves members without an accessibility modifier alone", () => {
        const code = transform(`
            class Tree {
                element: HTMLElement;

                open(): void {
                    this.element.focus();
                }
            }
        `);

        expect(code).not.toContain("_element");
        expect(code).not.toContain("_open");
    });

    it("is idempotent for names that are already prefixed", () => {
        const code = transform(`
            class Tree {
                private _element: HTMLElement;

                private _open(): void {
                    this._element.focus();
                }
            }
        `);

        expect(code).toContain("_element");
        expect(code).not.toContain("__element");
        expect(code).not.toContain("__open");
    });

    it("prefixes getters, setters and static members", () => {
        const code = transform(`
            class Tree {
                private static count = 0;

                private get size(): number {
                    return Tree.count;
                }

                private set size(value: number) {
                    this.width = value;
                }

                private width = 0;
            }
        `);

        expect(code).toContain("_count");
        expect(code).toContain("_size");
        expect(code).toContain("this._width = value");
    });

    it("keeps the constructor name", () => {
        const code = transform(`
            class Tree {
                private constructor() {}
            }
        `);

        expect(code).toContain("constructor()");
        expect(code).not.toContain("_constructor");
    });

    it("does not touch computed keys", () => {
        const code = transform(`
            const key = "render";

            class Tree {
                private [key](): void {}
            }
        `);

        expect(code).not.toContain("_key");
        expect(code).toContain("[key]");
    });

    it("prefixes an abstract member declaration", () => {
        const code = transform(`
            abstract class ScrollParent {
                protected abstract scroll(): void;

                public start(): void {
                    this.scroll();
                }
            }
        `);

        expect(code).toContain("this._scroll()");
    });

    it("prefixes a parameter property and its references", () => {
        const code = transform(`
            class Tree {
                constructor(private element: HTMLElement) {
                    element.focus();
                }

                public open(): void {
                    this.element.focus();
                }
            }
        `);

        expect(code).toContain("this._element = _element");
        expect(code).toContain("_element.focus()");
        expect(code).toContain("this._element.focus()");
    });

    it("rewrites this-references from arrow functions", () => {
        const code = transform(`
            class Tree {
                public open(): void {
                    const handle = () => this.render();
                    handle();
                }

                private render(): void {}
            }
        `);

        expect(code).toContain("this._render()");
    });

    it("does not rewrite this-references from a nested function", () => {
        const code = transform(`
            class Tree {
                public open(): void {
                    function handle(this: { render: () => void }) {
                        this.render();
                    }

                    handle();
                }

                private render(): void {}
            }
        `);

        expect(code).toContain("this.render()");
        expect(code).toContain("_render()");
    });

    it("keeps nested classes apart", () => {
        const code = transform(`
            class Outer {
                public run(): void {
                    class Inner {
                        public go(): void {
                            this.render();
                        }

                        private render(): void {}
                    }

                    new Inner().go();
                    this.log();
                }

                private log(): void {}
            }
        `);

        expect(code).toContain("this._render()");
        expect(code).toContain("this._log()");
    });

    it("does not rewrite an unrelated object with the same property name", () => {
        const code = transform(`
            class Tree {
                private render(): void {}

                public open(options: { render: () => void }): void {
                    options.render();
                }
            }
        `);

        expect(code).toContain("options.render()");
    });

    it("rewrites access to another instance of the class", () => {
        const code = transform(`
            class Node {
                public addChild(node: Node): void {
                    node.setParent(this);
                }

                private setParent(parent: Node): void {}
            }
        `);

        expect(code).toContain("node._setParent(this)");
    });

    it("takes a custom prefix", () => {
        const code = transform(
            `
                class Tree {
                    private render(): void {}

                    public open(): void {
                        this.render();
                    }
                }
            `,
            { prefix: "$" },
        );

        expect(code).toContain("this.$render()");
    });

    it("takes a custom accessibility list", () => {
        const code = transform(
            `
                class Tree {
                    private render(): void {}

                    protected draw(): void {}
                }
            `,
            { accessibility: ["private"] },
        );

        expect(code).toContain("_render()");
        expect(code).toContain("draw()");
        expect(code).not.toContain("_draw()");
    });

    it("prefixes members inherited from a base class in another file", () => {
        const code = transformProject(
            {
                "base.ts": `
                    export abstract class Base {
                        protected container: HTMLElement;

                        protected abstract scroll(): void;
                    }
                `,
                "sub.ts": `
                    import { Base } from "./base";

                    export default class Sub extends Base {
                        protected scroll(): void {
                            this.container.scrollTop = 0;
                        }
                    }
                `,
            },
            "sub.ts",
        );

        expect(code).toContain("this._container.scrollTop");
        expect(code).toContain("_scroll()");
    });

    it("follows the whole chain of base classes", () => {
        const code = transformProject(
            {
                "a.ts": `
                    export class A {
                        protected top: number;
                    }
                `,
                "b/index.ts": `
                    import { A } from "../a";

                    export default class B extends A {
                        protected middle: number;
                    }
                `,
                "c.ts": `
                    import B from "./b";

                    export class C extends B {
                        public run(): void {
                            this.top = this.middle;
                        }
                    }
                `,
            },
            "c.ts",
        );

        expect(code).toContain("this._top = this._middle");
    });

    it("follows a base class imported through an alias", () => {
        const code = transformProject(
            {
                "lib/base.ts": `
                    export default class Base {
                        protected container: HTMLElement;
                    }
                `,
                "sub.ts": `
                    import Base from "app/base";

                    export class Sub extends Base {
                        public clear(): void {
                            this.container.remove();
                        }
                    }
                `,
            },
            "sub.ts",
            { aliases: { "app/": "./lib/" } },
        );

        expect(code).toContain("this._container.remove()");
    });

    it("leaves a base class from a package alone", () => {
        const code = transform(`
            import { Widget } from "some-package";

            class Tree extends Widget {
                public open(): void {
                    this.container.focus();
                }
            }
        `);

        expect(code).toContain("this.container.focus()");
    });

    it("prefixes members inherited from a base class in the same file", () => {
        const code = transform(`
            class Base {
                protected container: HTMLElement;
            }

            class Sub extends Base {
                public clear(): void {
                    this.container.remove();
                }
            }
        `);

        expect(code).toContain("_container;");
        expect(code).toContain("this._container.remove()");
    });

    it("prefixes public members with prefixPublicMembers", () => {
        const code = transform(
            `
                class Tree {
                    public element: HTMLElement;
                    count = 0;

                    constructor(public options: object) {
                        this.options = options;
                    }

                    public open(): void {
                        this.render();
                        this.element.focus();
                        this.count += 1;
                    }

                    close(): void {
                        this.open();
                    }

                    public static create(): Tree {
                        return new Tree({});
                    }

                    public get size(): number {
                        return this.count;
                    }

                    private render(): void {}
                }
            `,
            { prefixPublicMembers: true },
        );

        expect(code).toContain("_open()");
        expect(code).toContain("_close()");
        expect(code).toContain("this._open()");
        expect(code).toContain("this._render()");
        expect(code).toContain("static _create()");
        expect(code).toContain("constructor(");
        expect(code).not.toContain("_constructor");
        expect(code).toContain("_element;");
        expect(code).toContain("this._element.focus()");
        expect(code).toContain("_count = 0");
        expect(code).toContain("this._count += 1");
        expect(code).toContain("constructor(_options)");
        expect(code).toContain("this._options = _options");
        expect(code).toContain("get _size()");
        expect(code).toContain("return this._count");
    });

    it("leaves the public members of excluded classes alone", () => {
        const code = transform(
            `
                class Tree {
                    public open(): void {
                        this.render();
                    }

                    private render(): void {}
                }

                class Node {
                    public open(): void {}
                }
            `,
            { excludeClasses: ["Tree"], prefixPublicMembers: true },
        );

        expect(code).toMatch(/class Tree \{\s*open\(\)/);
        expect(code).toContain("this._render()");
        expect(code).toContain("_render()");
        expect(code).toMatch(/class Node \{\s*_open\(\)/);
    });

    it("leaves public members alone without prefixPublicMembers", () => {
        const code = transform(
            `
                class Tree {
                    public open(): void {}
                }
            `,
            { excludeClasses: ["Other"] },
        );

        expect(code).toContain("open()");
        expect(code).not.toContain("_open");
    });

    it("renames inherited public members of a base class in another file", () => {
        const code = transformProject(
            {
                "base.ts": `
                    export class Base {
                        public open(): void {}
                        public element: HTMLElement;
                    }
                `,
                "sub.ts": `
                    import { Base } from "./base";

                    export class Sub extends Base {
                        public run(): void {
                            this.open();
                            this.element.focus();
                        }
                    }
                `,
            },
            "sub.ts",
            { prefixPublicMembers: true },
        );

        expect(code).toContain("_run()");
        expect(code).toContain("this._open()");
        expect(code).toContain("this._element.focus()");
    });

    it("renames an override of a renamed base method in an excluded class", () => {
        const code = transformProject(
            {
                "base.ts": `
                    export class Base {
                        public open(): void {}
                    }
                `,
                "sub.ts": `
                    import { Base } from "./base";

                    export class Sub extends Base {
                        public open(): void {
                            super.open();
                        }

                        public run(): void {
                            this.open();
                        }
                    }
                `,
            },
            "sub.ts",
            { excludeClasses: ["Sub"], prefixPublicMembers: true },
        );

        expect(code).toContain("_open()");
        expect(code).toContain("super._open()");
        expect(code).toContain("this._open()");
        expect(code).toContain("run()");
        expect(code).not.toContain("_run");
    });

    it("keeps an override of a kept method of an excluded base class", () => {
        const code = transformProject(
            {
                "base.ts": `
                    export class Base {
                        public open(): void {}
                    }
                `,
                "sub.ts": `
                    import { Base } from "./base";

                    export class Sub extends Base {
                        public open(): void {
                            super.open();
                        }

                        public run(): void {
                            this.open();
                        }
                    }
                `,
            },
            "sub.ts",
            { excludeClasses: ["Base"], prefixPublicMembers: true },
        );

        expect(code).toContain("open()");
        expect(code).not.toContain("_open");
        expect(code).toContain("super.open()");
        expect(code).toContain("_run()");
    });

    it("renames a public method called on another instance", () => {
        const code = transform(
            `
                class Node {
                    public addChild(node: Node): void {
                        node.setParent(this);
                    }

                    public setParent(parent: Node): void {}
                }
            `,
            { prefixPublicMembers: true },
        );

        expect(code).toContain("node._setParent(this)");
        expect(code).toContain("_addChild(");
    });

    it("prefixes the keys of object parameters with prefixParameterKeys", () => {
        const code = transform(
            `
                class Tree {
                    public open(node: Node): void {
                        this.render({ node, level: 1 });
                        this.render?.({ node });
                    }

                    private render({ node, level = 0 }: Params): void {}
                }
            `,
            { prefixParameterKeys: true },
        );

        expect(code).toMatch(
            /_render\(\{\s*_node: node,\s*_level: level = 0\s*\}\)/,
        );
        expect(code).toMatch(
            /this\._render\(\{\s*_node: node,\s*_level: 1\s*\}\)/,
        );
        expect(code).toMatch(/this\._render\?\.\(\{\s*_node: node\s*\}\)/);
    });

    it("leaves the keys of object parameters alone by default", () => {
        const code = transform(`
            class Tree {
                public open(node: Node): void {
                    this.render({ node });
                }

                private render({ node }: Params): void {}
            }
        `);

        expect(code).toMatch(/_render\(\{\s*node\s*\}\)/);
        expect(code).toMatch(/this\._render\(\{\s*node\s*\}\)/);
        expect(code).not.toContain("_node");
    });

    it("leaves the keys of a kept public method alone", () => {
        const code = transform(
            `
                class Tree {
                    public open({ node }: Params): void {
                        this.open({ node });
                    }
                }
            `,
            { prefixParameterKeys: true },
        );

        expect(code).not.toContain("_node");
    });

    it("prefixes constructor keys, at new and super, for a non-excluded class", () => {
        const code = transform(
            `
                class Handler {
                    constructor({ element, onClick }: Params) {}
                }

                class Sub extends Handler {
                    constructor() {
                        super({ element: null, onClick() {} });
                    }
                }

                class Tree {
                    private handler = new Handler({
                        element: this.element,
                        onClick: () => {},
                    });
                }
            `,
            {
                excludeClasses: ["Tree"],
                prefixParameterKeys: true,
                prefixPublicMembers: true,
            },
        );

        expect(code).toMatch(
            /constructor\(\{\s*_element: element,\s*_onClick: onClick\s*\}\)/,
        );
        expect(code).toMatch(
            /super\(\{\s*_element: null,\s*_onClick\(\) \{\}\s*\}\)/,
        );
        expect(code).toMatch(
            /new Handler\(\{\s*_element: this\.element,\s*_onClick:/,
        );
    });

    it("leaves constructor keys alone for an excluded class or public constructor", () => {
        const code = transform(
            `
                class Tree {
                    constructor({ element }: Params) {}
                }

                class Handler {
                    constructor({ element }: Params) {}
                }

                const tree = new Tree({ element: null });
                const handler = new Handler({ element: null });
            `,
            { excludeClasses: ["Tree"], prefixParameterKeys: true },
        );

        // Without prefixPublicMembers a constructor is public API everywhere.
        expect(code).not.toContain("_element");
    });

    it("prefixes the keys of a private constructor", () => {
        const code = transform(
            `
                class Tree {
                    private constructor({ element }: Params) {}

                    public static create(): Tree {
                        return new Tree({ element: null });
                    }
                }
            `,
            { prefixParameterKeys: true },
        );

        expect(code).toMatch(/constructor\(\{\s*_element: element\s*\}\)/);
        expect(code).toMatch(/new Tree\(\{\s*_element: null\s*\}\)/);
    });

    it("prefixes constructor keys of a class in another file", () => {
        const code = transformProject(
            {
                "handler.ts": `
                    export default class Handler {
                        constructor({ element, onClick }: Params) {}
                    }
                `,
                "index.ts": `
                    import Handler from "./handler";

                    export class Tree {
                        private handler = new Handler({
                            element: document.body,
                            onClick: () => {},
                        });
                    }
                `,
            },
            "index.ts",
            {
                excludeClasses: ["Tree"],
                prefixParameterKeys: true,
                prefixPublicMembers: true,
            },
        );

        expect(code).toMatch(
            /new Handler\(\{\s*_element: document\.body,\s*_onClick:/,
        );
    });

    it("prefixes the keys of an inherited method's parameters", () => {
        const code = transformProject(
            {
                "base.ts": `
                    export class Base {
                        protected render({ node }: Params): void {}
                    }
                `,
                "sub.ts": `
                    import { Base } from "./base";

                    export class Sub extends Base {
                        public open(node: Node): void {
                            this.render({ node });
                            super.render({ node });
                        }
                    }
                `,
            },
            "sub.ts",
            { prefixParameterKeys: true },
        );

        expect(code).toMatch(/this\._render\(\{\s*_node: node\s*\}\)/);
        expect(code).toMatch(/super\._render\(\{\s*_node: node\s*\}\)/);
    });

    it("prefixes the keys passed to another instance", () => {
        const code = transform(
            `
                class Node {
                    public addChild(node: Node): void {
                        node.setParent({ parent: this });
                    }

                    private setParent({ parent }: Params): void {}
                }
            `,
            { prefixParameterKeys: true },
        );

        expect(code).toMatch(/node\._setParent\(\{\s*_parent: this\s*\}\)/);
    });

    it("is idempotent for keys that are already prefixed", () => {
        const code = transform(
            `
                class Tree {
                    public open(node: Node): void {
                        this.render({ _node: node });
                    }

                    private render({ _node: node }: Params): void {}
                }
            `,
            { prefixParameterKeys: true },
        );

        expect(code).not.toContain("__node");
    });
});

describe("parameter keys of functions", () => {
    it("prefixes the keys of a function's object parameter and of its calls", () => {
        const code = transform(
            `
                function add({ left, right }: Params): number {
                    return left + right;
                }

                const scale = ({ value, factor = 1 }: ScaleParams) => value * factor;

                add({ left: 1, right: 2 });
                scale({ value: 3 });
            `,
            { prefixParameterKeys: true },
        );

        expect(code).toMatch(
            /function add\(\{\s*_left: left,\s*_right: right\s*\}\)/,
        );
        expect(code).toMatch(/add\(\{\s*_left: 1,\s*_right: 2\s*\}\)/);
        expect(code).toMatch(
            /\(\{\s*_value: value,\s*_factor: factor = 1\s*\}\) =>/,
        );
        expect(code).toMatch(/scale\(\{\s*_value: 3\s*\}\)/);
    });

    it("leaves the keys of a function that is passed as a value alone", () => {
        const code = transform(
            `
                function onClick({ target }: MouseEvent): void {}

                document.addEventListener("click", onClick);
                onClick({ target: null });
            `,
            { prefixParameterKeys: true },
        );

        expect(code).not.toContain("_target");
    });

    it("leaves the keys of the functions in excludeFunctions alone", () => {
        const code = transform(
            `
                export function render({ node }: Params): void {}

                render({ node: null });
            `,
            { excludeFunctions: ["render"], prefixParameterKeys: true },
        );

        expect(code).not.toContain("_node");
    });

    it("leaves the keys of functions alone without prefixParameterKeys", () => {
        const code = transform(`
            function render({ node }: Params): void {}

            render({ node: null });
        `);

        expect(code).not.toContain("_node");
    });

    it("prefixes the keys of a call to a function in another file", () => {
        const code = transformProject(
            {
                "iterate.ts": `
                    interface Options {
                        handleNode: () => void;
                        handleFolder: () => void;
                    }

                    const iterate = (tree: Node, { handleNode, handleFolder }: Options) => {};

                    export default iterate;
                `,
                "render.ts": `
                    type Params = { node: Node; level: number };

                    export function render({ node, level }: Params): void {}
                `,
                "index.ts": `
                    import iterate from "./iterate";
                    import { render } from "./render";

                    const handleNode = () => {};

                    iterate(tree, { handleNode, handleFolder: () => {} });
                    render({ node, level: 1 });
                `,
            },
            "index.ts",
            { prefixParameterKeys: true },
        );

        expect(code).toMatch(
            /iterate\(tree, \{\s*_handleNode: handleNode,\s*_handleFolder:/,
        );
        expect(code).toMatch(/render\(\{\s*_node: node,\s*_level: 1\s*\}\)/);
    });

    it("keeps the keys of an exported function whose parameter type is exported", () => {
        const code = transformProject(
            {
                "classNames.ts": `
                    export interface ClassNamesOptions {
                        classPrefix: string;
                    }

                    const createClassNames = ({ classPrefix }: ClassNamesOptions) => ({
                        border: classPrefix + "-border",
                    });

                    export default createClassNames;
                `,
                "index.ts": `
                    import createClassNames from "./classNames";

                    export class Tree {
                        private classNames = createClassNames(this.options);
                        private options: ClassNamesOptions;
                    }
                `,
            },
            "classNames.ts",
            { prefixParameterKeys: true },
        );

        // The options of an exported type can come from anywhere, so the
        // keys stay.
        expect(code).not.toContain("_classPrefix");
    });

    it("keeps the keys of a function called with an object built elsewhere", () => {
        const code = transform(
            `
                function render({ node }: { node: Node }): void {}

                const params = { node: null };
                render(params);
                render({ node: null });
            `,
            { prefixParameterKeys: true },
        );

        expect(code).not.toContain("_node");
    });

    it("rejects a non-literal passed from another file to a prefixed parameter", () => {
        expect(() =>
            transformProject(
                {
                    "iterate.ts": `
                        interface Options {
                            handleNode: () => void;
                        }

                        export const iterate = ({ handleNode }: Options) => {};
                    `,
                    "index.ts": `
                        import { iterate } from "./iterate";

                        const options = { handleNode: () => {} };
                        iterate(options);
                    `,
                },
                "index.ts",
                { prefixParameterKeys: true },
            ),
        ).toThrow(
            /iterate\(\.\.\.\) at .*index\.ts:5 passes an object that is not a literal/,
        );
    });

    it("rejects a non-literal passed to a method with prefixed keys", () => {
        expect(() =>
            transform(
                `
                    class Tree {
                        public open(params: Params): void {
                            this.render(params);
                        }

                        private render({ node }: Params): void {}
                    }
                `,
                { prefixParameterKeys: true },
            ),
        ).toThrow(
            /\.render\(\.\.\.\) at .* passes an object that is not a literal/,
        );
    });

    it("keeps the keys of a call to a function another file passes around", () => {
        const code = transformProject(
            {
                "handler.ts": `
                    export function onClick({ target }: MouseEvent): void {}

                    document.addEventListener("click", onClick);
                `,
                "index.ts": `
                    import { onClick } from "./handler";

                    onClick({ target: null });
                `,
            },
            "index.ts",
            { prefixParameterKeys: true },
        );

        expect(code).not.toContain("_target");
    });
});

describe("following types", () => {
    const publicOptions: Options = {
        excludeClasses: ["Tree"],
        prefixPublicMembers: true,
    };

    it("rewrites a call through a member typed with a class in another file", () => {
        const code = transformProject(
            {
                "handler.ts": `
                    export default class Handler {
                        public getState(): string { return ""; }
                    }
                `,
                "tree.ts": `
                    import Handler from "./handler";

                    export class Tree {
                        private handler: Handler;

                        public getState(): string {
                            return this.handler.getState();
                        }
                    }
                `,
            },
            "tree.ts",
            publicOptions,
        );

        expect(code).toContain("this._handler._getState()");
        expect(code).toMatch(/\n\s+getState\(\) \{/);
    });

    it("rewrites a call through a typed parameter of a plain function", () => {
        const code = transform(`
            class Node {
                private setParent(parent: Node): void {}
            }

            function attach(node: Node, parent: Node): void {
                node.setParent(parent);
            }
        `);

        expect(code).toContain("node._setParent(parent)");
    });

    it("rewrites a call through a variable initialised with new", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                const handler = new Handler();
                handler.run();
            `,
            publicOptions,
        );

        expect(code).toContain("handler._run()");
    });

    it("rewrites a call through a variable holding the result of a renamed method", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                class Tree {
                    public start(): void {
                        const handler = this.createHandler();
                        handler.run();
                        this.createHandler().run();
                    }

                    private createHandler(): Handler {
                        return new Handler();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toContain("const handler = this._createHandler()");
        expect(code).toContain("handler._run()");
        expect(code).toContain("this._createHandler()._run()");
    });

    it("infers the return type of a method from what it returns", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                class Tree {
                    public start(): void {
                        this.createHandler().run();
                    }

                    private createHandler() {
                        return new Handler();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toContain("this._createHandler()._run()");
    });

    it("rewrites calls on the elements of a typed array", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                class Tree {
                    private handlers: Handler[] = [];

                    public start(): void {
                        for (const handler of this.handlers) {
                            handler.run();
                        }

                        this.handlers[0].run();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toContain("handler._run()");
        expect(code).toContain("this._handlers[0]._run()");
    });

    it("rewrites a static call through the class name", () => {
        const code = transform(
            `
                class Handler {
                    public static create(): Handler {
                        return new Handler();
                    }
                }

                Handler.create();
            `,
            publicOptions,
        );

        expect(code).toContain("Handler._create()");
    });

    it("rewrites a call through a cast", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                function start(x: unknown): void {
                    (x as Handler).run();
                }
            `,
            publicOptions,
        );

        expect(code).toContain("._run()");
    });

    it("rewrites a call through a destructured parameter typed by a local interface", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                interface Params {
                    handler: Handler;
                }

                function start({ handler }: Params): void {
                    handler.run();
                }
            `,
            publicOptions,
        );

        expect(code).toContain("handler._run()");
    });

    it("rewrites a call through a member typed with an imported function type", () => {
        const code = transformProject(
            {
                "handler.ts": `
                    export default class Handler {
                        public run(): void {}
                    }
                `,
                "types.ts": `
                    import type Handler from "./handler";

                    export type GetHandler = () => Handler;
                `,
                "tree.ts": `
                    import type { GetHandler } from "./types";

                    export class Tree {
                        private getHandler: GetHandler;

                        public start(): void {
                            this.getHandler().run();
                        }
                    }
                `,
            },
            "tree.ts",
            publicOptions,
        );

        expect(code).toContain("this._getHandler()._run()");
    });

    it("leaves an object of unknown type alone", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                function start(x): void {
                    x.run();
                }
            `,
            publicOptions,
        );

        expect(code).toContain("x.run()");
    });

    it("does not resolve this inside a nested regular function", () => {
        const code = transform(`
            class Tree {
                public start(): void {
                    setTimeout(function () {
                        this.render();
                    });
                }

                private render(): void {}
            }
        `);

        expect(code).toContain("this.render()");
        expect(code).toContain("_render()");
    });

    it("keeps a method that implements an interface", () => {
        const code = transform(
            `
                interface Hint {
                    remove(): void;
                }

                class GhostHint implements Hint {
                    public remove(): void {}

                    public other(): void {}
                }

                class Tree {
                    private hint: Hint;

                    public clear(): void {
                        this.hint.remove();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toMatch(/\n\s+remove\(\) \{/);
        expect(code).toContain("_other()");
        expect(code).toContain("this._hint.remove()");
        expect(code).not.toContain("_remove");
    });

    it("keeps the methods of the built-in protocols", () => {
        const code = transform(
            `
                class Url {
                    public toString(): string {
                        return "";
                    }

                    public toJSON(): string {
                        return this.toString();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).not.toContain("_toString");
        expect(code).not.toContain("_toJSON");
    });

    it("rewrites a call through a union of project classes", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                class Special extends Handler {
                    public run(): void {}
                }

                function start(handler: Handler | Special | null): void {
                    handler?.run();
                }
            `,
            publicOptions,
        );

        expect(code).toContain("handler?._run()");
    });

    it("rewrites a call through a generic", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                class Box<T> {
                    constructor(public value: T) {}
                }

                function start(box: Box<Handler>): void {
                    box.value.run();
                    const { value } = box;
                    value.run();
                }
            `,
            publicOptions,
        );

        expect(code).toContain("box._value._run()");
        expect(code).toContain("value._run()");
    });

    it("rewrites a call through an inferred callback parameter", () => {
        const code = transform(
            `
                class Handler {
                    public run(): void {}
                }

                class Tree {
                    private handlers: Handler[] = [];

                    public start(): void {
                        this.handlers.forEach((handler) => handler.run());
                        this.handlers.find((handler) => handler !== null)?.run();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toContain("handler => handler._run()");
        expect(code).toContain("?._run()");
    });

    it("keeps a member that a base class from outside the project has", () => {
        const code = transform(
            `
                class Widget extends HTMLElement {
                    public focus(): void {
                        this.render();
                    }

                    public render(): void {
                        this.focus();
                    }
                }
            `,
            { prefixPublicMembers: true },
        );

        expect(code).toContain("this.focus()");
        expect(code).not.toContain("_focus");
        expect(code).toContain("this._render()");
    });

    it("rejects a reference through a union that disagrees about the name", () => {
        expect(() =>
            transform(
                `
                    class Handler {
                        public run(): void {}
                    }

                    interface Runnable {
                        run(): void;
                    }

                    function start(x: Handler | Runnable): void {
                        x.run();
                    }
                `,
                publicOptions,
            ),
        ).toThrow(/"run" at .*test\.ts:11 refers to a member that is prefixed/);
    });

    it("resolves imports with the paths of the project's tsconfig", () => {
        const code = transformProject(
            {
                "lib/base.ts": `
                    export default class Base {
                        protected container: HTMLElement;
                    }
                `,
                "sub.ts": `
                    import Base from "app/base";

                    export class Sub extends Base {
                        public clear(): void {
                            this.container.remove();
                        }
                    }
                `,
                "tsconfig.json": JSON.stringify({
                    compilerOptions: {
                        module: "ESNext",
                        moduleResolution: "bundler",
                        paths: { "app/*": ["./lib/*"] },
                        strict: true,
                    },
                }),
            },
            "sub.ts",
            { tsconfig: "tsconfig.json" },
        );

        expect(code).toContain("this._container.remove()");
    });

    it("keeps the members in excludeMembers", () => {
        const code = transform(
            `
                class Tree {
                    private render(): void {}

                    private draw(): void {
                        this.render();
                    }
                }
            `,
            { excludeMembers: ["render"] },
        );

        expect(code).toContain("this.render()");
        expect(code).not.toContain("_render");
        expect(code).toContain("_draw()");
    });
});

describe("classes from packages", () => {
    const publicOptions: Options = { prefixPublicMembers: true };

    const packageFiles = {
        "node_modules/uploader/package.json": JSON.stringify({
            name: "uploader",
            types: "index.d.ts",
        }),
        "node_modules/uploader/index.d.ts": `
            export interface UploadOptions {
                endpoint: string;
            }

            export declare class Upload {
                constructor(file: File, options: UploadOptions);
                file: File;
                url: string | null;
                start(): void;
                abort(shouldTerminate?: boolean): Promise<void>;
            }
        `,
    };

    it("keeps the members of a class declared in a package", () => {
        const code = transformProject(
            {
                ...packageFiles,
                "wrapper.ts": `
                    import { Upload } from "uploader";

                    export class Wrapper {
                        private upload: Upload;

                        constructor(file: File) {
                            this.upload = new Upload(file, { endpoint: "/" });
                        }

                        public start(): void {
                            this.upload.start();
                        }

                        public getSize(): number {
                            return this.upload.file.size;
                        }

                        public async abort(): Promise<void> {
                            if (this.upload.url) {
                                await this.upload.abort(true);
                            }
                        }
                    }
                `,
            },
            "wrapper.ts",
            publicOptions,
        );

        expect(code).toContain("this._upload.start()");
        expect(code).toContain("this._upload.file.size");
        expect(code).toContain("this._upload.url");
        expect(code).toContain("this._upload.abort(true)");
        expect(code).toContain('{\n      endpoint: "/"');
    });

    it("keeps the keys of an object pattern typed with a class from a package", () => {
        const code = transformProject(
            {
                ...packageFiles,
                "wrapper.ts": `
                    import { Upload } from "uploader";

                    export const getUrl = (upload: Upload): string | null => {
                        const { url } = upload;
                        return url;
                    };
                `,
            },
            "wrapper.ts",
            publicOptions,
        );

        expect(code).toContain("url\n  } = upload");
    });
});

describe("includePackages", () => {
    const files = {
        "index.ts": `
            import { Upload } from "uploader";

            export class Field {
                private upload = new Upload({ endpoint: "/", parallel: 1 });

                public open(): void {
                    this.upload.start();
                }
            }
        `,
        "node_modules/uploader/lib/helper.js": `
            export class Helper {
                run() {}
            }
        `,
        "node_modules/uploader/lib/index.d.ts": `
            export declare class Upload {
                constructor(options: { endpoint: string; parallel: number });
                start(): void;
            }
        `,
        "node_modules/uploader/lib/upload.ts": `
            import { Socket } from "socket";

            export interface UploadOptions {
                endpoint: string;
                parallel: number;
            }

            export class Upload {
                private socket = new Socket();

                constructor(public options: UploadOptions) {}

                start(): void {
                    this.socket.connect(this.options.endpoint);
                }
            }
        `,
        "node_modules/uploader/node_modules/socket/index.ts": `
            export class Socket {
                private url = "";

                connect(url: string): void {
                    this.url = url;
                }
            }
        `,
        "node_modules/uploader/package.json": JSON.stringify({
            name: "uploader",
            types: "lib/index.d.ts",
        }),
        "tsconfig.json": JSON.stringify({
            compilerOptions: {
                module: "esnext",
                moduleResolution: "bundler",
                paths: {
                    uploader: ["./node_modules/uploader/lib/upload.ts"],
                },
                strict: true,
                target: "esnext",
            },
        }),
    };
    const uploadFile = "node_modules/uploader/lib/upload.ts";
    const includeOptions: Options = {
        entry: "index.ts",
        includePackages: ["uploader"],
        tsconfig: "tsconfig.json",
    };

    it("renames the source of the package", () => {
        const code = transformProject(files, uploadFile, includeOptions);

        expect(code).toContain("_start()");
        expect(code).toContain("this._options._endpoint");
    });

    it("renames the references to the package in the project", () => {
        const code = transformProject(files, "index.ts", includeOptions);

        expect(code).toContain("open()");
        expect(code).toContain("this._upload._start()");
        expect(code).toContain('_endpoint: "/"');
        expect(code).toContain("_parallel: 1");
    });

    it("leaves the package alone when it is not included", () => {
        const options = { ...includeOptions, includePackages: ["upload"] };

        expect(transformProject(files, "index.ts", options)).toContain(
            "this._upload.start()",
        );

        expect(transformProject(files, uploadFile, options)).not.toContain(
            "_start",
        );
    });

    it("keeps the names of what the public API reaches", () => {
        const code = transformProject(
            {
                ...files,
                "index.ts": `export { Upload } from "uploader";`,
            },
            uploadFile,
            includeOptions,
        );

        expect(code).toContain("start()");
        expect(code).not.toContain("_start()");
        expect(code).toContain("this._socket");
        expect(code).toContain("this.options.endpoint");
    });

    it("does not include the dependencies of the package", () => {
        expect(transformProject(files, uploadFile, includeOptions)).toContain(
            "this._socket.connect(",
        );

        expect(
            transformProject(
                files,
                "node_modules/uploader/node_modules/socket/index.ts",
                includeOptions,
            ),
        ).not.toContain("_url");
    });

    it("does not rename the JavaScript of the package", () => {
        const code = transformProject(
            files,
            "node_modules/uploader/lib/helper.js",
            includeOptions,
        );

        expect(code).not.toContain("_run");
    });

    it.each([
        ["an import", `import { Upload } from "uploader"; new Upload();`],
        ["a re-export", `export { Upload } from "uploader";`],
        ["a dynamic import", `export const load = () => import("uploader");`],
        ["an import type", `export type U = import("uploader").Upload;`],
    ])("throws when %s resolves to a declaration file", (_name, code) => {
        expect(() =>
            transformProject({ ...files, "index.ts": code }, "index.ts", {
                ...includeOptions,
                tsconfig: false,
            }),
        ).toThrow(/"uploader" at .*index\.ts:1 .*lib\/index\.d\.ts/);
    });

    it("throws when the package is not found", () => {
        expect(() =>
            transformProject(
                { "index.ts": `export { Upload } from "uploader";` },
                "index.ts",
                { ...includeOptions, tsconfig: false },
            ),
        ).toThrow("resolves it to nothing");
    });
});

describe("JavaScript", () => {
    const files = {
        "index.js": `
            import { Tree } from "./tree.js";

            const draw = (tree) => tree.render();

            /** @param {Tree} tree */
            const drawTyped = (tree) => tree.render();

            export const run = () => {
                const created = new Tree("a");

                return [created.render(), draw(created), drawTyped(created)];
            };
        `,
        "tree.js": `
            export class Tree {
                level = 0;

                /** @private */
                secret = 1;

                constructor(name) {
                    this.name = name;
                }

                render() {
                    return this.update() + this.level + this.name;
                }

                /** @protected */
                update() {
                    return this.secret;
                }
            }
        `,
    };

    it("renames the members that JSDoc marks as private or protected", () => {
        const code = transformProject(files, "tree.js");

        expect(code).toContain("_secret = 1");
        expect(code).toContain("return this._secret");
        expect(code).toContain("_update()");
        expect(code).toContain("this._update() + this.level");
        expect(code).toMatch(/\srender\(\)/);
    });

    it.each<[string, Options]>([
        ["prefixPublicMembers", { prefixPublicMembers: true }],
        ["entry", { entry: "index.js" }],
    ])("renames public members with %s", (_name, options) => {
        const tree = transformProject(files, "tree.js", options);

        expect(tree).toContain("_level = 0");
        expect(tree).toContain("_render()");

        const index = transformProject(files, "index.js", options);

        expect(index).toContain("created._render()");
        expect(index).toContain("drawTyped = tree => tree._render()");
    });

    it("keeps a property that is only assigned in the constructor", () => {
        const code = transformProject(files, "tree.js", { entry: "index.js" });

        expect(code).toContain("this.name = name");
        expect(code).toContain("+ this.name");
    });

    // A limitation, see "JavaScript" in the README
    it("does not follow a parameter without a type", () => {
        const code = transformProject(files, "index.js", { entry: "index.js" });

        expect(code).toContain("draw = tree => tree.render()");
    });
});

describe("object patterns", () => {
    const publicOptions: Options = { prefixPublicMembers: true };

    it("renames the keys of a pattern that destructures this", () => {
        const code = transform(
            `
                class Field {
                    renderer: string = "";
                    private fieldName: string = "";

                    public render(): string {
                        const { fieldName, renderer } = this;
                        return fieldName + renderer;
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toMatch(
            /const \{\s*_fieldName: fieldName,\s*_renderer: renderer\s*\} = this;/,
        );
    });

    it("renames only the private keys without prefixPublicMembers", () => {
        const code = transform(`
            class Field {
                public renderer: string = "";
                private fieldName: string = "";

                public render(): string {
                    const { fieldName, renderer } = this;
                    return fieldName + renderer;
                }
            }
        `);

        expect(code).toMatch(
            /const \{\s*_fieldName: fieldName,\s*renderer\s*\} = this;/,
        );
    });

    it("renames a key with a different local name and a default", () => {
        const code = transform(`
            class Field {
                private input?: HTMLInputElement;

                public clear(): void {
                    const { input: element = null } = this;
                    element?.remove();
                }
            }
        `);

        expect(code).toContain("_input: element = null");
    });

    it("renames the keys of a pattern that destructures a typed variable", () => {
        const code = transform(`
            class Node {
                private parent: Node | null = null;

                public static getParent(node: Node): Node | null {
                    const { parent } = node;
                    return parent;
                }
            }
        `);

        expect(code).toMatch(/const \{\s*_parent: parent\s*\} = node;/);
    });

    it("keeps the keys of a pattern that destructures an interface", () => {
        const code = transform(
            `
                interface Callbacks {
                    onDelete?: () => void;
                }

                class Field {
                    private callbacks: Callbacks = {};

                    public delete(): void {
                        const { onDelete } = this.callbacks;
                        onDelete?.();
                    }
                }
            `,
            publicOptions,
        );

        expect(code).toMatch(/const \{\s*onDelete\s*\} = this\._callbacks;/);
    });

    it("renames the keys of a destructuring assignment", () => {
        const code = transform(`
            class Field {
                private input: string = "";

                public read(): string {
                    let input: string;
                    ({ input } = this);
                    return input;
                }
            }
        `);

        expect(code).toMatch(/\(\{\s*_input: input\s*\} = this\);/);
    });

    it("renames the keys of a nested pattern", () => {
        const code = transform(`
            class Child {
                private name: string = "";
            }

            class Parent {
                private child = new Child();

                public getName(): string {
                    const { child: { name } } = this;
                    return name;
                }
            }
        `);

        expect(code).toMatch(/_child: \{\s*_name: name\s*\}/);
    });

    it("keeps the rest element of a pattern", () => {
        const code = transform(`
            class Field {
                private input: string = "";

                public copy(): object {
                    const { input, ...rest } = this;
                    return { input, rest };
                }
            }
        `);

        expect(code).toContain("_input: input,");
        expect(code).toContain("...rest");
    });
});

describe("entry", () => {
    const entryOptions: Options = { entry: "index.ts" };

    it("renames the public members of classes the API does not reach", () => {
        const code = transformProject(
            {
                "index.ts": `
                    import { Renderer } from "./renderer";

                    export class Tree {
                        private renderer = new Renderer();

                        public open(): void {
                            this.renderer.render();
                        }
                    }
                `,
                "renderer.ts": `
                    export class Renderer {
                        public render(): void {}
                    }
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("open()");
        expect(code).toContain("this._renderer._render()");
    });

    it("renames the properties of internal interfaces everywhere", () => {
        const files = {
            "area.ts": `
                interface Area {
                    bottom: number;
                    top: number;
                }

                export const getArea = (top: number): Area => ({
                    bottom: top + 10,
                    top,
                });
            `,
            "index.ts": `
                import { getArea } from "./area";

                export const getHeight = (): number => {
                    const area = getArea(10);
                    const { top, bottom } = area;
                    return area.bottom - top + bottom;
                };
            `,
        };

        expect(transformProject(files, "area.ts", entryOptions)).toMatch(
            /_bottom: top \+ 10,\s*_top: top/,
        );

        const code = transformProject(files, "index.ts", entryOptions);

        expect(code).toMatch(/_top: top,\s*_bottom: bottom\s*\} = area;/);
        expect(code).toContain("area._bottom - top");
    });

    it("keeps the properties of exported types", () => {
        const code = transformProject(
            {
                "index.ts": `
                    export interface Options {
                        animate: boolean;
                    }

                    interface State {
                        animate: boolean;
                    }

                    export const create = (options: Options): boolean => {
                        const state: State = { animate: false };
                        return options.animate && state.animate;
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("options.animate && state._animate");
        expect(code).toContain("_animate: false");
    });

    it("renames an object literal that reaches an interface later", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Point {
                        x: number;
                    }

                    const read = (point: Point): number => point.x;

                    export const run = (): number => {
                        const point = { x: 1 };
                        return read(point);
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("point._x");
        expect(code).toContain("_x: 1");
    });

    it("keeps an interface that a DOM object is assigned to", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Box {
                        height: number;
                        top: number;
                    }

                    export const measure = (element: HTMLElement): number => {
                        const box: Box = element.getBoundingClientRect();
                        return box.top + box.height;
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("box.top + box.height");
    });

    it("keeps the names of values that escape to unknown or an index", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Saved {
                        open: string[];
                    }

                    interface Flags {
                        dirty: boolean;
                    }

                    interface Counts {
                        total: number;
                    }

                    const store = (value: unknown): string =>
                        JSON.stringify(value);

                    export const save = (open: string[]): string => {
                        const saved: Saved = { open };
                        const flags: Flags = { dirty: true };
                        const counts: Counts = { total: 1 };
                        const key = "total" as keyof Counts;
                        return store(saved) + Object.keys(flags) + counts[key];
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("const saved = {\n    open\n  }");
        expect(code).toContain("dirty: true");
        expect(code).toContain("total: 1");
    });

    it("keeps the members of a class that the API exposes", () => {
        const code = transformProject(
            {
                "index.ts": `
                    import { Node } from "./node";

                    export const getRoot = (): Node => new Node();
                `,
                "node.ts": `
                    export class Node {
                        public children: Node[] = [];
                        private level = 0;

                        public isRoot(): boolean {
                            return this.level === 0;
                        }
                    }
                `,
            },
            "node.ts",
            entryOptions,
        );

        expect(code).toContain("children = []");
        expect(code).toContain("isRoot()");
        expect(code).toContain("this._level === 0");
    });

    it("renames the hidden members of a public class", () => {
        const code = transformProject(
            {
                "index.ts": `
                    export class Tree {
                        /** @hidden */
                        public index = new Map<string, Tree>();

                        /**
                         * @hidden
                         */
                        constructor({ id }: { id: string }) {
                            this.addToIndex(id);
                        }

                        /** @internal */
                        public addToIndex(id: string): void {
                            this.index.set(id, this);
                        }

                        public open(): void {}
                    }
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("_index = new Map()");
        expect(code).toContain("this._addToIndex(id)");
        expect(code).toContain("_addToIndex(id) {");
        expect(code).toContain("open() {}");
        // The constructor is how users create a Tree: its keys stay.
        expect(code).toContain("constructor({\n    id\n  })");
    });

    it("keeps the hidden fields of a class whose instances are enumerated", () => {
        const code = transformProject(
            {
                "index.ts": `
                    class Base {
                        /** @hidden */
                        public level = 0;
                    }

                    export class Node extends Base {
                        /** @hidden */
                        public index = new Map<string, Node>();

                        /** @hidden */
                        public addToIndex(id: string): void {
                            this.index.set(id, this);
                        }

                        public getData(): string[] {
                            const keys: string[] = [];

                            for (const key in this) {
                                keys.push(key);
                            }

                            return keys;
                        }
                    }
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("index = new Map()");
        expect(code).not.toContain("_index");
        expect(code).toContain("level = 0");
        expect(code).toContain("_addToIndex(id) {");
    });

    it("passes a typed parameter object on to super", () => {
        const files = {
            "element.ts": `
                export interface ElementParams {
                    level: number;
                    name: string;
                }

                export class Element {
                    private name: string;

                    constructor({ level, name }: ElementParams) {
                        this.name = name + level;
                    }
                }
            `,
            "folder.ts": `
                import { Element, ElementParams } from "./element";

                interface FolderParams extends ElementParams {
                    open: boolean;
                }

                export class Folder extends Element {
                    private open: boolean;

                    constructor(params: FolderParams) {
                        super(params);
                        this.open = params.open;
                    }
                }
            `,
            "index.ts": `
                import { Folder } from "./folder";

                export const create = (): object => {
                    const params = { level: 1, name: "a", open: true };
                    return new Folder(params);
                };
            `,
        };
        const options: Options = { ...entryOptions, prefixParameterKeys: true };

        expect(transformProject(files, "element.ts", options)).toMatch(
            /constructor\(\{\s*_level: level,\s*_name: name\s*\}\)/,
        );

        const folder = transformProject(files, "folder.ts", options);

        expect(folder).toContain("super(params);");
        expect(folder).toContain("this._open = params._open;");
        expect(transformProject(files, "index.ts", options)).toMatch(
            /_level: 1,\s*_name: "a",\s*_open: true/,
        );
    });

    it("follows internal types through Map, Set and Promise", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Area {
                        bottom: number;
                        top: number;
                    }

                    interface Item {
                        id: string;
                    }

                    const areas = new Map<string, Area>();
                    const items = new Set<Item>();
                    const load = async (): Promise<Item> => ({ id: "a" });

                    export const run = async (): Promise<number> => {
                        areas.set("a", { bottom: 2, top: 1 });
                        items.add({ id: "b" });

                        const item = await load();
                        let total = item.id.length;

                        for (const i of items) {
                            total += i.id.length;
                        }

                        const area = areas.get("a");

                        return total + (area ? area.top + area.bottom : 0);
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toMatch(/areas\.set\("a", \{\s*_bottom: 2,\s*_top: 1/);
        expect(code).toMatch(/items\.add\(\{\s*_id: "b"/);
        expect(code).toMatch(/async \(\) => \(\{\s*_id: "a"/);
        expect(code).toContain("item._id.length");
        expect(code).toContain("i._id.length");
        expect(code).toContain("area._top + area._bottom");
    });

    it("keeps the names of what a container serializes", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Saved {
                        open: string[];
                    }

                    interface Entry {
                        label: string;
                    }

                    const store = new Map<string, Saved>();
                    const entries = new Map<string, Entry>();

                    export const save = (): string => {
                        store.set("a", { open: [] });
                        entries.set("b", { label: "x" });

                        return (
                            JSON.stringify(store.get("a")) +
                            JSON.stringify(Object.fromEntries(entries))
                        );
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toMatch(/store\.set\("a", \{\s*open: \[\]/);
        // Object.fromEntries gives an index signature of Entry.
        expect(code).toMatch(/entries\.set\("b", \{\s*label: "x"/);
    });

    it("keeps the names of what a generic helper serializes or parses", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Entry {
                        label: string;
                    }

                    interface Loaded {
                        name: string;
                    }

                    interface Kept {
                        title: string;
                    }

                    const save = <T,>(value: T): string => JSON.stringify(value);
                    const load = <T,>(text: string): T => JSON.parse(text) as T;
                    const keep = <T,>(value: T): T => value;
                    const log = <T extends Bounded>(value: T): string =>
                        JSON.stringify(value);

                    interface Bounded {
                        size: number;
                    }

                    class Store<T> {
                        private items: T[] = [];

                        public add(item: T): void {
                            this.items.push(item);
                        }

                        public save(): string {
                            return JSON.stringify(this.items);
                        }
                    }

                    interface Stored {
                        key: string;
                    }

                    export const run = (): string => {
                        const loaded = load<Loaded>("{}");
                        const kept = keep<Kept>({ title: "k" });
                        const store = new Store<Stored>();

                        store.add({ key: "s" });

                        return (
                            log({ size: 1 }) +
                            save<Entry>({ label: "x" }) +
                            loaded.name +
                            kept.title +
                            store.save()
                        );
                    };
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toMatch(/save\(\{\s*label: "x"/);
        expect(code).toContain("loaded.name");
        expect(code).toMatch(/add\(\{\s*key: "s"/);
        expect(code).toMatch(/log\(\{\s*size: 1/);
        // Passing through a generic that does not serialize is no escape.
        expect(code).toMatch(/keep\(\{\s*_title: "k"/);
        expect(code).toContain("kept._title");
    });

    it("keeps the names of what a generic helper parses, passed with type arguments", () => {
        const files = {
            "json.ts": `
                export const getJson = async <T,>(response: Response): Promise<T> =>
                    (await response.json()) as T;
            `,
            "index.ts": `
                import { getJson } from "./json";

                interface Data {
                    uploadId: string;
                }

                interface Kept {
                    title: string;
                }

                const keep = <T,>(value: T): T => value;
                const getLocal = <T,>(text: string): T => JSON.parse(text) as T;

                export const run = async (url: string): Promise<string> => {
                    const data = await fetch(url).then(getJson<Data>);
                    const local = ["{}"].map(getLocal<Data>)[0];
                    const kept = [{ title: "k" }].map(keep<Kept>)[0];

                    return data.uploadId + local?.uploadId + kept?.title;
                };
            `,
        };

        const code = transformProject(files, "index.ts", entryOptions);

        expect(code).toContain("data.uploadId");
        expect(code).toContain("local?.uploadId");
        // Passing through a generic that does not parse is no escape.
        expect(code).toMatch(/\{\s*_title: "k"/);
        expect(code).toContain("kept?._title");
    });

    it("keeps the members of a global augmentation, and what they reach", () => {
        const files = {
            "init.ts": `
                interface Options {
                    prefix?: string;
                }

                interface Internal {
                    count: number;
                }

                const init = (form: HTMLElement, options: Options = {}): void => {
                    const internal: Internal = { count: 1 };

                    console.log(form, options.prefix, internal.count);
                };

                export default init;
            `,
            "index.ts": `
                import init from "./init";

                declare global {
                    interface Window {
                        initForm: typeof init;
                    }
                }

                window.initForm = init;
            `,
        };

        expect(transformProject(files, "index.ts", entryOptions)).toContain(
            "window.initForm = init",
        );

        const code = transformProject(files, "init.ts", entryOptions);

        expect(code).toContain("options.prefix");
        expect(code).toContain("internal._count");
    });

    it("links a class that passes itself as this to an interface", () => {
        const files = {
            "handler.ts": `
                export interface HandlerTree {
                    focus(): void;
                    open(): void;
                }

                export class Handler {
                    private tree: HandlerTree;

                    constructor(tree: HandlerTree) {
                        this.tree = tree;
                    }

                    public run(): void {
                        this.tree.open();
                        this.tree.focus();
                    }
                }
            `,
            "index.ts": `
                import { Handler } from "./handler";

                export class Tree {
                    private handler = new Handler(this);

                    public open(): void {}

                    /** @hidden */
                    public focus(): void {}
                }
            `,
        };

        const handler = transformProject(files, "handler.ts", entryOptions);

        // open is public API of Tree, so the interface keeps it too.
        expect(handler).toContain("this._tree.open();");
        expect(handler).toContain("this._tree._focus();");

        const tree = transformProject(files, "index.ts", entryOptions);

        expect(tree).toContain("open() {}");
        expect(tree).toContain("_focus() {}");
    });

    // The way tree-element wires its handlers: the tree passes itself, a
    // collaborator and its options object, typed as a Pick of a public type.
    it("renames what a handler uses of the tree, a collaborator and options", () => {
        const files = {
            "handler.ts": `
                import type { TreeOptions } from "./options";

                export type HandlerOptions = Pick<TreeOptions, "multiSelect">;

                export interface HandlerSelection {
                    select(): void;
                    toggle(): void;
                }

                export interface HandlerTree {
                    focusNode(): void;
                    getTree(): number;
                }

                export class Handler {
                    private options: HandlerOptions;
                    private selection: HandlerSelection;
                    private tree: HandlerTree;

                    constructor(
                        tree: HandlerTree,
                        selection: HandlerSelection,
                        options: HandlerOptions,
                    ) {
                        this.tree = tree;
                        this.selection = selection;
                        this.options = options;
                    }

                    public run(): number {
                        if (this.options.multiSelect) {
                            this.selection.toggle();
                            this.tree.focusNode();
                        } else {
                            this.selection.select();
                        }

                        return this.tree.getTree();
                    }
                }
            `,
            "index.ts": `
                import { Handler } from "./handler";
                import { Selection } from "./selection";
                import type { TreeOptions } from "./options";

                export type { TreeOptions } from "./options";

                export class Tree {
                    private handler: Handler;
                    private options: TreeOptions;
                    private selection: Selection;

                    constructor(options: TreeOptions) {
                        this.options = options;
                        this.selection = new Selection();
                        this.handler = new Handler(
                            this,
                            this.selection,
                            this.options,
                        );
                    }

                    /** @hidden */
                    public focusNode(): void {}

                    public getTree(): number {
                        return this.handler.run();
                    }
                }
            `,
            "options.ts": `
                export interface TreeOptions {
                    multiSelect: boolean;
                }
            `,
            "selection.ts": `
                export class Selection {
                    public select(): void {}

                    public toggle(): void {}
                }
            `,
        };

        const handler = transformProject(files, "handler.ts", entryOptions);

        // multiSelect is an option, getTree is public API of Tree.
        expect(handler).toContain("this._options.multiSelect");
        expect(handler).toContain("return this._tree.getTree();");
        // focusNode is hidden; Selection is not public API.
        expect(handler).toContain("this._tree._focusNode();");
        expect(handler).toContain("this._selection._select();");
        expect(handler).toContain("this._selection._toggle();");
        expect(handler).toContain("_run() {");

        const tree = transformProject(files, "index.ts", entryOptions);

        expect(tree).toContain("_focusNode() {}");
        expect(tree).toContain("getTree() {");
        expect(tree).toContain("return this._handler._run();");

        const selection = transformProject(files, "selection.ts", entryOptions);

        expect(selection).toContain("_select() {}");
        expect(selection).toContain("_toggle() {}");
    });

    it("keeps an interface that a generic value without constraint reaches", () => {
        const code = transformProject(
            {
                "index.ts": `
                    interface Shape {
                        size: number;
                    }

                    const read = (shape: Shape): number => shape.size;

                    export const run = <T,>(value: T): number =>
                        read(value as unknown as Shape) + read(value as Shape);
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("shape.size");
    });

    it("keeps a class member that structurally implements a public interface", () => {
        const code = transformProject(
            {
                "index.ts": `
                    export interface Listener {
                        handle(): void;
                    }

                    class Handler {
                        public handle(): void {}
                        public other(): void {}
                    }

                    export const getListener = (): Listener => new Handler();
                `,
            },
            "index.ts",
            entryOptions,
        );

        expect(code).toContain("handle() {}");
        expect(code).toContain("_other() {}");
    });

    describe("the in operator", () => {
        const transformIn = (check: string): string =>
            transformProject(
                {
                    "index.ts": `
                        interface Detail {
                            code: number;
                        }

                        interface Circle {
                            detail: Detail;
                            radius: number;
                        }

                        interface Square {
                            side: number;
                        }

                        const circle: Circle = { detail: { code: 1 }, radius: 2 };
                        const square: Square = { side: 3 };

                        const has = <T extends object>(value: T): boolean =>
                            "radius" in value;

                        ${check}
                    `,
                },
                "index.ts",
                entryOptions,
            );

        it("keeps only the name of a literal key", () => {
            const code = transformIn(`
                const getSize = (shape: Circle | Square): number =>
                    "radius" in shape ? shape.radius : shape.side;

                export const size = getSize(circle) + getSize(square);
            `);

            expect(code).toContain('"radius" in shape');
            expect(code).toMatch(/\sradius: 2/);
            expect(code).toContain("shape.radius : shape._side");
            expect(code).toContain("_side: 3");
            expect(code).toContain("_detail: {");
            expect(code).toContain("_code: 1");
        });

        it("keeps nothing when the type does not have the literal key", () => {
            const code = transformIn(`export const old = "resume" in circle;`);

            expect(code).toContain("_radius: 2");
            expect(code).toContain("_detail: {");
        });

        it("keeps the names of a key with a literal type", () => {
            const code = transformIn(`
                const key: "detail" | "radius" = "radius";
                const check = (name: "detail" | "radius") => name in circle;

                export const found = check(key);
            `);

            expect(code).toMatch(/\sradius: 2/);
            expect(code).toMatch(/\sdetail: \{/);
            expect(code).toContain("_side: 3");
        });

        it("keeps all names for a key that is not known", () => {
            const code = transformIn(
                `export const check = (name: string) => name in circle;`,
            );

            expect(code).toMatch(/\sradius: 2/);
            expect(code).toMatch(/\sdetail: \{/);
            expect(code).toMatch(/\scode: 1/);
        });

        it("keeps the name of a class member", () => {
            const code = transformIn(`
                class RequestError extends Error {
                    request = "a";
                    response = "b";
                }

                const getRequest = (error: Error | RequestError) =>
                    "request" in error ? error.request : null;

                export const request = getRequest(new RequestError());
            `);

            expect(code).toMatch(/\srequest = "a"/);
            expect(code).toContain("error.request :");
            expect(code).toContain('_response = "b"');
        });

        it("keeps the names of what a generic function checks", () => {
            const code = transformIn(`export const found = has(circle);`);

            expect(code).toMatch(/\sradius: 2/);
        });
    });
});

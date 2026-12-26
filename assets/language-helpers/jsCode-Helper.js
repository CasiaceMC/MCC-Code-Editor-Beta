/*
 * jsCode-Helper.js
 * -----------------------------------------------------------------------
 * Contains logic SPECIFIC to editing JavaScript in the code editor.
 * Nothing in here should be needed by main.js for any other language.
 *
 * This file registers itself on window.languageHelpers.javascript so
 * main.js can call into it generically, without knowing JS-specific
 * details itself.
 * -----------------------------------------------------------------------
 */

(function () {
  /*
   * Enhanced syntax coloring via tokenizer patching
   * -----------------------------------------------------------------------
   * Monaco's built-in JS/TS tokenizer only emits broad categories.
   * We splice higher-priority rules in at the front of its rule list
   * so our colors take precedence while autocomplete/diagnostics remain
   * tied to the "javascript" language id.
   * -----------------------------------------------------------------------
   */
  function patchJavaScriptTokenizer(monacoInstance) {
    if (window.__jsTokenizerPatchPromise) {
      return window.__jsTokenizerPatchPromise;
    }

    var languages = monacoInstance.languages.getLanguages();
    var jsLanguage = null;
    for (var i = 0; i < languages.length; i++) {
      if (languages[i].id === "javascript") {
        jsLanguage = languages[i];
        break;
      }
    }
    if (!jsLanguage || typeof jsLanguage.loader !== "function") {
      console.warn("Could not locate Monaco's built-in javascript language loader to patch.");
      window.__jsTokenizerPatchPromise = Promise.resolve();
      return window.__jsTokenizerPatchPromise;
    }

    window.__jsTokenizerPatchPromise = new Promise(function (resolve) {
      var disposable = monacoInstance.languages.onLanguage("javascript", function () {
        if (disposable) disposable.dispose();
        jsLanguage.loader().then(function (mod) {
          setTimeout(function () {
            applyTokenizerPatch(monacoInstance, mod);
            resolve();
          }, 50);
        }).catch(function (err) {
          console.warn("Failed to load javascript language module for patching", err);
          resolve();
        });
      });

      setTimeout(function () {
        jsLanguage.loader().then(function (mod) {
          if (!window.__jsTokenizerActuallyPatched) {
            applyTokenizerPatch(monacoInstance, mod);
          }
          resolve();
        }).catch(function () { resolve(); });
      }, 800);
    });

    return window.__jsTokenizerPatchPromise;
  }

  function applyTokenizerPatch(monacoInstance, mod) {
    if (window.__jsTokenizerActuallyPatched) return;
    window.__jsTokenizerActuallyPatched = true;

    try {
      var tokenizerRoot = mod.language && mod.language.tokenizer && mod.language.tokenizer.root;
      if (!tokenizerRoot) {
        console.warn("Unexpected javascript tokenizer shape; could not patch.");
        return;
      }

      var bracketRule        = [ /[{}()\[\]]/, "@brackets" ];
      var lineCommentRule    = [ /\/\/.*$/, "comment.mineral" ];
      // Block comments push into a dedicated continuation state instead of
      // trying to match /* ... */ in one shot — a single-line regex can
      // only ever match a comment that opens and closes on the same line,
      // so anything spanning multiple lines fell through to Monaco's own
      // (unpatched, plain "comment") continuation state and lost its color.
      var docCommentStartRule   = [ /\/\*\*(?!\/)/, "comment.mineral", "@mineralDocComment" ];
      var blockCommentStartRule = [ /\/\*/, "comment.mineral", "@mineralComment" ];
      // Plain quotes never contain interpolation, so a flat regex is fine.
      var stringRule         = [ /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/, "string.mineral" ];
      // Backtick strings push into their own state so `${...}` can be
      // recognized and handed back to the normal code rules (via @root)
      // instead of being swallowed whole as plain string text.
      var templateStartRule  = [ /`/, "string.mineral", "@mineralTemplate" ];
      var numberRule         = [ /\b\d+(\.\d+)?([eE][+-]?\d+)?\b/, "number.mineral" ];
      var eventRule          = [ /\b(\w*[Ee]vent\w*|beforeEvents|afterEvents|on[A-Z]\w*|subscribe|unsubscribe)\b(?=\s*[(.]|\s*=|\s*;|\s*$)/, "event.mineral" ];
      var moduleKeywordRule  = [ /\b(import|export|default|from)\b/, "module.mineral" ];
      var bindingRule        = [ /\b(const|let|var)\b/, "binding.mineral" ];
      var definitionRule     = [ /\b(function|class|extends|async|static|get|set)\b/, "definition.mineral" ];
      var controlKeywordRule = [ /\b(return|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|typeof|instanceof|in|of|await|yield|new)\b/, "keyword.mineral" ];
      var selfRefRule        = [ /\b(this|super)\b/, "selfref.mineral" ];
      var literalRule        = [ /\b(true|false|null|undefined)\b/, "literal.mineral" ];
      var constantRule       = [ /\b[A-Z][A-Z0-9_]{2,}\b/, "constant.mineral" ];
      var operatorRule       = [ /(===|!==|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\+=|-=|\*=|\/=|=>|[+\-*/%=<>!&|^~?:])/, "operator.mineral" ];
      var namespaceRule      = [ /\b(world|system|console|Math|JSON|Object|Array|Number|String|Boolean)\b(?=\.)/, "namespace.mineral" ];
      var functionCallRule   = [ /\b[a-zA-Z_$][\w$]*\b(?=\s*\()/, "function.mineral" ];
      var propertyAccessRule = [ /(?<=\.)[a-zA-Z_$][\w$]*\b(?!\s*\()/, "property.mineral" ];
      var classNameRule      = [ /\b[A-Z][A-Za-z0-9_]*\b/, "type.mineral" ];
      var variableRule       = [ /\b[a-z_$][\w$]*\b/, "variable.mineral" ];

      var customRules = [
        bracketRule, lineCommentRule, docCommentStartRule, blockCommentStartRule, templateStartRule, stringRule, numberRule,
        eventRule, moduleKeywordRule, bindingRule, definitionRule, controlKeywordRule,
        selfRefRule, literalRule, constantRule, operatorRule, namespaceRule,
        functionCallRule, propertyAccessRule, classNameRule, variableRule
      ];

      for (var j = customRules.length - 1; j >= 0; j--) {
        tokenizerRoot.unshift(customRules[j]);
      }

      // Multi-line block comment continuation — every line until the
      // closing */ (inclusive) is colored as comment.mineral, regardless
      // of how many lines the comment spans.
      mod.language.tokenizer.mineralComment = [
        [ /[^\/*]+/, "comment.mineral" ],
        [ /\*\//, "comment.mineral", "@pop" ],
        [ /[\/*]/, "comment.mineral" ]
      ];

      // JSDoc comments (/** ... */, never the empty /**/): the delimiters and
      // prose keep the normal comment color, while @tags, {types} and the
      // parameter name after them get their own colors.
      mod.language.tokenizer.mineralDocComment = [
        [ /\*\//, "comment.mineral", "@pop" ],
        [ /@(?:param|arg|argument|property|prop|typedef|callback)\b/, "doc.tag.mineral", "@mineralDocParamHead" ],
        [ /@[A-Za-z]+/, "doc.tag.mineral" ],
        [ /\{/, "doc.type.mineral", "@mineralDocType" ],
        [ /[^@{*\/]+/, "comment.mineral" ],
        [ /[@{*\/]/, "comment.mineral" ]
      ];

      mod.language.tokenizer.mineralDocParamHead = [
        [ /[ \t]+/, "comment.mineral" ],
        [ /\{/, { token: "doc.type.mineral", switchTo: "@mineralDocParamType" } ],
        [ /\[?[A-Za-z_$][\w$.]*\]?/, { token: "doc.name.mineral", next: "@pop" } ],
        [ /./, { token: "@rematch", next: "@pop" } ]
      ];

      mod.language.tokenizer.mineralDocParamType = [
        [ /\*\//, { token: "@rematch", next: "@pop" } ],
        [ /\{/, "doc.type.mineral", "@mineralDocType" ],
        [ /\}/, { token: "doc.type.mineral", switchTo: "@mineralDocName" } ],
        [ /[^{}*]+/, "doc.type.mineral" ],
        [ /\*/, "doc.type.mineral" ]
      ];

      mod.language.tokenizer.mineralDocName = [
        [ /[ \t]+/, "comment.mineral" ],
        [ /\[?[A-Za-z_$][\w$.]*\]?/, { token: "doc.name.mineral", next: "@pop" } ],
        [ /./, { token: "@rematch", next: "@pop" } ]
      ];

      mod.language.tokenizer.mineralDocType = [
        [ /\*\//, { token: "@rematch", next: "@pop" } ],
        [ /\{/, "doc.type.mineral", "@mineralDocType" ],
        [ /\}/, { token: "doc.type.mineral", next: "@pop" } ],
        [ /[^{}*]+/, "doc.type.mineral" ],
        [ /\*/, "doc.type.mineral" ]
      ];

      // Template literal body: plain text stays string.mineral, but a
      // ${ hands off to @mineralInterpolation so the expression inside is
      // tokenized as real code (via @root) instead of string text.
      mod.language.tokenizer.mineralTemplate = [
        [ /\$\{/, "delimiter.mineral", "@mineralInterpolation" ],
        [ /[^`\\$]+/, "string.mineral" ],
        [ /\\./, "string.mineral" ],
        [ /\$(?!\{)/, "string.mineral" ],
        [ /`/, "string.mineral", "@pop" ]
      ];

      // Tracks brace depth so nested object literals inside ${ } don't
      // pop back to the template state early on their own closing brace.
      mod.language.tokenizer.mineralInterpolation = [
        [ /\{/, "delimiter.mineral", "@mineralInterpolation" ],
        [ /\}/, { token: "delimiter.mineral", next: "@pop" } ],
        { include: "@root" }
      ];

      monacoInstance.languages.setMonarchTokensProvider("javascript", mod.language);

      // Re-apply here too (not just from setup()) — this runs at the point
      // where the language module is confirmed fully loaded, which is a
      // much stronger guarantee of running after, and not being silently
      // undone by, whatever the TypeScript worker's own async
      // initialization does to the language configuration.
      fixCommentAutoClosing(monacoInstance);

      try {
        var models = monacoInstance.editor.getModels();
        models.forEach(function (model) {
          if (model.getLanguageId && model.getLanguageId() === "javascript" && model.tokenization) {
            model.tokenization.forceTokenization(model.getLineCount());
          }
        });
      } catch (tokErr) {
        console.warn("Could not force eager tokenization", tokErr);
      }
    } catch (outerErr) {
      console.warn("applyTokenizerPatch failed unexpectedly", outerErr);
    }
  }

  function configureDiagnostics(monacoInstance) {
    // Live/automatic checking (the squiggles shown while typing) is
    // syntax-only — noSemanticValidation/noSuggestionDiagnostics stop
    // Monaco's own automatic marker-pushing adapter from ever calling
    // semantic/suggestion checks, so full type-checking against the
    // bundled (and inevitably version-drifting) Bedrock API types never
    // surfaces as a live false alarm. Syntax validation stays on
    // regardless, since that's unambiguous no matter which API version's
    // types happen to be loaded.
    //
    // checkJs stays TRUE though — that's a compiler option, not a
    // diagnostics option, and it's what actually enables the underlying
    // type-checking machinery for .js files at all. It does NOT re-enable
    // live semantic squiggles, but it's required for the Diagnose button
    // (editor-overlays.js's runDiagnostics) to get real results when it
    // calls getSemanticDiagnostics()/getSuggestionDiagnostics() directly
    // on the worker.
    monacoInstance.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
      noSuggestionDiagnostics: true
    });

    monacoInstance.languages.typescript.javascriptDefaults.setCompilerOptions({
      target: monacoInstance.languages.typescript.ScriptTarget.ES2020,
      module: monacoInstance.languages.typescript.ModuleKind.ES2015,
      allowNonTsExtensions: true,
      allowJs: true,
      checkJs: true
    });
  }

  function registerCustomSnippets(monacoInstance) {
    monacoInstance.languages.registerCompletionItemProvider("javascript", {
      triggerCharacters: ["@"],
      provideCompletionItems: function (model, position) {
        const line = model.getLineContent(position.lineNumber);
        const textBefore = line.substring(0, position.column - 1);

        // Check if @ is typed and we're in a string (after 'from')
        if (textBefore.includes("from") && textBefore.includes("@")) {
          const word = model.getWordUntilPosition(position);
          const range = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: position.column - 1,
            endColumn: word.endColumn
          };

          const minecraftApis = [
            { label: "@minecraft/server", detail: "Minecraft Server API" },
            { label: "@minecraft/server-ui", detail: "Minecraft Server UI API" }
          ];

          return {
            suggestions: minecraftApis.map(api => ({
              label: api.label,
              kind: monacoInstance.languages.CompletionItemKind.Module,
              insertText: api.label,
              documentation: api.detail,
              range: range,
              sortText: "0" + api.label
            }))
          };
        }

        // Regular snippets
        if (isInsideBlockComment(model, position)) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn
        };

        return {
          suggestions: [
            {
              label: "clog",
              kind: monacoInstance.languages.CompletionItemKind.Snippet,
              insertText: "console.log(${1:value});",
              insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
              documentation: "console.log shorthand",
              range: range
            }
          ]
        };
      }
    });
  }

  var MINECRAFT_TYPE_DEFS = [
    { id: "server",    moduleName: "@minecraft/server",    libPath: "file:///node_modules/@minecraft/server/index.d.ts" },
    { id: "server-ui", moduleName: "@minecraft/server-ui", libPath: "file:///node_modules/@minecraft/server-ui/index.d.ts" }
  ];

  // ── @minecraft/server.d.ts patch ────────────────────────────────────────
  // The bundled server.d.ts types CustomCommandRegistry.registerCommand's
  // callback return as strictly `CustomCommandResult`, but the real
  // Bedrock Script API allows the callback to return nothing at all —
  // `undefined | CustomCommandResult` — since returning a result is only
  // needed when you want to control success/failure/message feedback.
  // That mismatch was producing a false "Type 'void' is not assignable to
  // type 'CustomCommandResult'" error on perfectly valid commands. Patched
  // here, after fetch and before addExtraLib, rather than hand-editing the
  // source file — same pattern already used for the manifest.json schema
  // patch in files-panel.js, so if the bundled server.d.ts is ever
  // upgraded to a version that already has this fix, the regex below
  // simply stops matching and becomes a harmless no-op.
  //
  // The real declaration is multi-line with a trailing comma right after
  // the return type, immediately before the closing paren:
  //   callback: (
  //       origin: CustomCommandOrigin,
  //       ...args: any[],
  //   ) => CustomCommandResult,
  //   ): void;
  // so the optional `,?` below is what lets the regex match it.
  function patchServerTypeDefs(typeText) {
    return typeText.replace(
      /(registerCommand\s*\([^;]*?=>\s*)CustomCommandResult(\s*,?\s*\))/,
      "$1CustomCommandResult | undefined$2"
    );
  }

  var TYPE_DEF_PATCHES = {
    "@minecraft/server": patchServerTypeDefs
  };

  var minecraftLibDisposables = {};

  function loadMinecraftTypeDefinitions(monacoInstance) {
    if (!window.editorStorage) return;

    if (!window.__mccTypesListenerBound) {
      window.__mccTypesListenerBound = true;
      document.addEventListener("mcc-packages-changed", function (e) {
        var id = e.detail && e.detail.id;
        if (id === "server" || id === "server-ui") loadMinecraftTypeDefinitions(monacoInstance);
      });
    }

    MINECRAFT_TYPE_DEFS.forEach(function (def) {
      window.editorStorage.getPackage(def.id).then(function (record) {
        if (minecraftLibDisposables[def.id]) {
          try { minecraftLibDisposables[def.id].dispose(); } catch (err) {}
          minecraftLibDisposables[def.id] = null;
        }

        var current = record && record.current;
        if (!current || !current.text) return;

        var patch = TYPE_DEF_PATCHES[def.moduleName];
        var patchedText = patch ? patch(current.text) : current.text;

        if (patch && window.settingsPanel && window.settingsPanel.setPatchStatus) {
          var alreadyFixed = /CustomCommandResult\s*\|\s*undefined/.test(current.text);
          var ok = patchedText !== current.text || alreadyFixed;
          window.settingsPanel.setPatchStatus(def.id, ok, "registerCommand return type text did not match");
        }

        var wrapped =
          'declare module "' + def.moduleName + '" {\n' +
          patchedText +
          '\n}\n';
        minecraftLibDisposables[def.id] =
          monacoInstance.languages.typescript.javascriptDefaults.addExtraLib(wrapped, def.libPath);
      }).catch(function (err) {
        console.warn("Could not load installed Minecraft types for " + def.id, err);
      });
    });
  }

  // ── Project files as a virtual filesystem (real relative-import
  //    resolution) ─────────────────────────────────────────────────────
  // Monaco's JS/TS language service can only resolve a relative import
  // like "./functions.js" if something has actually registered a lib at a
  // matching file:// path — by default it has no idea the project's other
  // open files even correspond to importable modules, which is what
  // produced the "Cannot find module" false alarm on legitimate
  // same-project imports. Every re-sync fully clears and re-registers, so
  // renames/deletes/edits in the project tree are reflected rather than
  // accumulating stale entries. window.filesPanel calls
  // window.languageHelpers.javascript.syncProjectFiles(files) whenever the
  // tree changes; files-panel.js is the source of truth for what the
  // project's files actually are.
  var lastMonacoInstance = null;
  var projectLibDisposables = [];

  function clearProjectLibs() {
    projectLibDisposables.forEach(function (d) {
      try { d.dispose(); } catch (err) {}
    });
    projectLibDisposables = [];
  }

  function syncProjectFiles(files) {
    if (!lastMonacoInstance) return;
    clearProjectLibs();
    (files || []).forEach(function (f) {
      if (!f || !f.path || typeof f.content !== "string") return;
      if (!/\.js$/i.test(f.path)) return;
      try {
        var uri = lastMonacoInstance.Uri.from({ scheme: "file", path: "/" + f.path }).toString();
        var disposable = lastMonacoInstance.languages.typescript.javascriptDefaults.addExtraLib(f.content, uri);
        projectLibDisposables.push(disposable);
      } catch (err) {
        console.warn("Could not register project file for import resolution", f.path, err);
      }
    });
  }

  // ── Import-path ("./", "../") file/folder suggestions ────────────────
  // Triggered inside a string literal right after "from " or "import(" —
  // once a relative-path prefix is typed, suggests the files and
  // subfolders that actually exist at that resolved location in the
  // project tree (via window.filesPanel.getProjectFiles()), the same way
  // an IDE's own import autocomplete works.
  function resolveRelativeDir(currentDir, typedDirPart) {
    var parts = (currentDir ? currentDir.split("/") : []).concat(typedDirPart ? typedDirPart.split("/") : []);
    var stack = [];
    parts.forEach(function (seg) {
      if (seg === "" || seg === ".") return;
      if (seg === "..") stack.pop();
      else stack.push(seg);
    });
    return stack.join("/");
  }

  function registerImportPathCompletion(monacoInstance) {
    if (window.__jsImportPathCompletionRegistered) return;
    window.__jsImportPathCompletionRegistered = true;

    monacoInstance.languages.registerCompletionItemProvider("javascript", {
      triggerCharacters: ["/", "."],
      provideCompletionItems: function (model, position) {
        var line = model.getLineContent(position.lineNumber);
        var textBefore = line.substring(0, position.column - 1);
        var match = textBefore.match(/from\s+["']([./][^"']*)$/) ||
          textBefore.match(/import\s*\(\s*["']([./][^"']*)$/) ||
          textBefore.match(/import\s+["']([./][^"']*)$/);
        if (!match) return { suggestions: [] };

        var files = (window.filesPanel && window.filesPanel.getProjectFiles && window.filesPanel.getProjectFiles()) || [];
        if (files.length === 0) return { suggestions: [] };

        var typedPath = match[1];
        var lastSlash = typedPath.lastIndexOf("/");
        var typedDirPart = lastSlash === -1 ? "" : typedPath.slice(0, lastSlash);

        // files-panel.js encodes Monaco model URIs as
        // inmemory://model/<encodeURIComponent(projectPath)> — decoding
        // that back out is how this provider knows which directory the
        // currently-open file itself lives in, to resolve "./" and "../"
        // against.
        var currentPath = "";
        try { currentPath = decodeURIComponent(model.uri.path.replace(/^\//, "")); } catch (err) {}
        var currentDir = currentPath.indexOf("/") === -1 ? "" : currentPath.slice(0, currentPath.lastIndexOf("/"));

        var resolvedDirPath = resolveRelativeDir(currentDir, typedDirPart);
        var replaceStart = position.column - (typedPath.length - (lastSlash + 1));
        var range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: replaceStart,
          endColumn: position.column
        };

        var suggestions = [];
        var seenFiles = {};
        var seenFolders = {};

        files.forEach(function (f) {
          if (!f || !f.path) return;
          var fDir = f.path.indexOf("/") === -1 ? "" : f.path.slice(0, f.path.lastIndexOf("/"));
          var fName = f.path.indexOf("/") === -1 ? f.path : f.path.slice(f.path.lastIndexOf("/") + 1);

          if (fDir === resolvedDirPath && !seenFiles[fName]) {
            seenFiles[fName] = true;
            suggestions.push({
              label: fName,
              kind: monacoInstance.languages.CompletionItemKind.File,
              insertText: fName,
              range: range
            });
          }

          var prefix = resolvedDirPath ? resolvedDirPath + "/" : "";
          if (fDir !== resolvedDirPath && fDir.indexOf(prefix) === 0) {
            var nextSeg = fDir.slice(prefix.length).split("/")[0];
            if (nextSeg && !seenFolders[nextSeg]) {
              seenFolders[nextSeg] = true;
              suggestions.push({
                label: nextSeg + "/",
                kind: monacoInstance.languages.CompletionItemKind.Folder,
                insertText: nextSeg + "/",
                command: { id: "editor.action.triggerSuggest", title: "" },
                range: range
              });
            }
          }
        });

        return { suggestions: suggestions };
      }
    });
  }

  // ── JSDoc support ────────────────────────────────────────────────────────
  var JSDOC_TAGS = [
    { tag: "param",      snippet: null, doc: "Documents a function parameter" },
    { tag: "returns",    snippet: "@returns {${1:type}} ${2:description}", doc: "Documents the return value" },
    { tag: "type",       snippet: "@type {${1:type}}", doc: "Declares the type of a variable or property" },
    { tag: "typedef",    snippet: "@typedef {${1:type}} ${2:Name}", doc: "Defines a custom type" },
    { tag: "property",   snippet: "@property {${1:type}} ${2:name} ${3:description}", doc: "Documents a property of an object" },
    { tag: "throws",     snippet: "@throws {${1:type}} ${2:description}", doc: "Documents an error that can be thrown" },
    { tag: "template",   snippet: "@template ${1:T}", doc: "Declares a generic type parameter" },
    { tag: "callback",   snippet: "@callback ${1:Name}", doc: "Defines a callback type" },
    { tag: "example",    snippet: "@example", doc: "Adds a usage example" },
    { tag: "deprecated", snippet: "@deprecated ${1:reason}", doc: "Marks something as deprecated" },
    { tag: "default",    snippet: "@default ${1:value}", doc: "Documents a default value" },
    { tag: "see",        snippet: "@see ${1:reference}", doc: "Points to related information" },
    { tag: "async",      snippet: "@async", doc: "Marks an async function" },
    { tag: "private",    snippet: "@private", doc: "Marks as private" },
    { tag: "readonly",   snippet: "@readonly", doc: "Marks as read-only" }
  ];

  var JSDOC_BUILTIN_TYPES = [
    "string", "number", "boolean", "object", "any", "unknown", "void", "null",
    "undefined", "bigint", "symbol", "Function", "Object", "Array", "Promise",
    "Map", "Set", "Date", "RegExp", "Error"
  ];

  var JSDOC_COMPOUND_TYPES = [
    "string[]", "number[]", "boolean[]", "object[]", "Array<string>", "Array<number>",
    "Promise<void>", "Record<string, any>", "Map<string, any>", "Set<string>"
  ];

  var mcTypeNamesCache = {};

  function isInsideBlockComment(model, position) {
    var before = model.getValueInRange({
      startLineNumber: 1, startColumn: 1,
      endLineNumber: position.lineNumber, endColumn: position.column
    });
    return before.lastIndexOf("/*") > before.lastIndexOf("*/");
  }

  function getDocCommentContext(model, position) {
    var offset = model.getOffsetAt(position);
    var before = model.getValue().slice(0, offset);
    var open = before.lastIndexOf("/**");
    if (open === -1 || before.lastIndexOf("*/") > open) return null;
    return { openOffset: open, offset: offset };
  }

  function getParamNamesBelow(model, ctx) {
    var result = { all: [], documented: {} };
    var text = model.getValue();
    var closeIdx = text.indexOf("*/", ctx.offset);
    if (closeIdx === -1) return result;

    var comment = text.slice(ctx.openOffset, closeIdx);
    var re = /@param\s+(?:\{[^}]*\}\s+)?\[?([A-Za-z_$][\w$.]*)/g;
    var m;
    while ((m = re.exec(comment))) result.documented[m[1]] = true;

    var after = text.slice(closeIdx + 2, closeIdx + 602);
    var start = after.indexOf("(");
    if (start === -1 || /[;{}]/.test(after.slice(0, start))) return result;

    var depth = 0, cur = "", parts = [];
    for (var i = start + 1; i < after.length; i++) {
      var ch = after.charAt(i);
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (ch === ")") {
        if (depth === 0) { parts.push(cur); break; }
        depth--;
      }
      if (ch === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
      cur += ch;
    }
    parts.forEach(function (p) {
      var mm = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(p);
      if (mm) result.all.push(mm[1]);
    });
    return result;
  }

  function getImportedNames(model) {
    var names = {};
    var re = /import\s*\{([^}]*)\}\s*from\s*["']@minecraft\/server(?:-ui)?["']/g;
    var m;
    var text = model.getValue();
    while ((m = re.exec(text))) {
      m[1].split(",").forEach(function (s) {
        var n = s.trim().split(/\s+as\s+/).pop();
        if (n) names[n] = true;
      });
    }
    return names;
  }

  function getMinecraftTypeNames() {
    var out = [];
    ["server", "server-ui"].forEach(function (id) {
      var cur = window.settingsPanel && window.settingsPanel.getInstalledCurrent && window.settingsPanel.getInstalledCurrent(id);
      if (!cur || !cur.text) return;
      var key = id + "@" + cur.version;
      if (!mcTypeNamesCache[key]) {
        var names = [];
        var re = /export\s+(?:declare\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/g;
        var m;
        while ((m = re.exec(cur.text))) names.push(m[1]);
        mcTypeNamesCache[key] = names;
      }
      mcTypeNamesCache[key].forEach(function (n) {
        out.push({ name: n, module: id === "server" ? "@minecraft/server" : "@minecraft/server-ui" });
      });
    });
    return out;
  }

  function buildTypeSuggestions(monacoInstance, model, range) {
    var K = monacoInstance.languages.CompletionItemKind;
    var out = [];
    JSDOC_BUILTIN_TYPES.forEach(function (t) {
      out.push({ label: t, kind: K.Keyword, insertText: t, sortText: "0" + t, range: range });
    });
    JSDOC_COMPOUND_TYPES.forEach(function (t) {
      out.push({ label: t, kind: K.Keyword, insertText: t, sortText: "1" + t, range: range });
    });
    var imported = getImportedNames(model);
    getMinecraftTypeNames().forEach(function (e) {
      var isImported = !!imported[e.name];
      out.push({
        label: e.name,
        kind: K.Class,
        insertText: isImported ? e.name : 'import("' + e.module + '").' + e.name,
        detail: isImported ? e.module : 'adds import("' + e.module + '")',
        filterText: e.name,
        sortText: (isImported ? "0" : "2") + e.name,
        range: range
      });
    });
    return out;
  }

  function registerJsDocCompletion(monacoInstance) {
    if (window.__jsDocCompletionRegistered) return;
    window.__jsDocCompletionRegistered = true;
    var K = monacoInstance.languages.CompletionItemKind;
    var SNIPPET = monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet;

    monacoInstance.languages.registerCompletionItemProvider("javascript", {
      triggerCharacters: ["@", "{", " ", "|", "<", ","],
      provideCompletionItems: function (model, position) {
        var ctx = getDocCommentContext(model, position);
        if (!ctx) return { suggestions: [] };

        var lineNo = position.lineNumber;
        var before = model.getLineContent(lineNo).slice(0, position.column - 1);

        var typeMatch = /@(?:param|arg|argument|property|prop|typedef|type|returns?|throws?|yields?|this|extends|augments)\s+\{([^}]*)$/.exec(before);
        if (typeMatch) {
          var typeWord = /[\w$.]*$/.exec(typeMatch[1])[0];
          return {
            suggestions: buildTypeSuggestions(monacoInstance, model, {
              startLineNumber: lineNo, endLineNumber: lineNo,
              startColumn: position.column - typeWord.length, endColumn: position.column
            })
          };
        }

        var nameMatch = /@(?:param|arg|argument)\s+\{[^}]*\}\s+\[?([\w$.]*)$/.exec(before);
        if (nameMatch) {
          var info = getParamNamesBelow(model, ctx);
          var nameRange = {
            startLineNumber: lineNo, endLineNumber: lineNo,
            startColumn: position.column - nameMatch[1].length, endColumn: position.column
          };
          return {
            suggestions: info.all.map(function (name, i) {
              var done = !!info.documented[name];
              return {
                label: name,
                kind: K.Variable,
                insertText: name,
                detail: done ? "already documented" : "parameter",
                sortText: (done ? "1" : "0") + i,
                range: nameRange
              };
            })
          };
        }

        var tagMatch = /(?:^|\s)@([A-Za-z]*)$/.exec(before);
        if (tagMatch) {
          var tagRange = {
            startLineNumber: lineNo, endLineNumber: lineNo,
            startColumn: position.column - tagMatch[1].length - 1, endColumn: position.column
          };
          var pinfo = getParamNamesBelow(model, ctx);
          var nextName = "name";
          for (var i = 0; i < pinfo.all.length; i++) {
            if (!pinfo.documented[pinfo.all[i]]) { nextName = pinfo.all[i]; break; }
          }
          return {
            suggestions: JSDOC_TAGS.map(function (t, idx) {
              var snippet = t.tag === "param"
                ? "@param {${1:type}} ${2:" + nextName + "} ${3:description}"
                : t.snippet;
              return {
                label: "@" + t.tag,
                kind: K.Snippet,
                insertText: snippet,
                insertTextRules: SNIPPET,
                documentation: t.doc,
                filterText: "@" + t.tag,
                sortText: "0" + (idx < 10 ? "0" : "") + idx,
                range: tagRange
              };
            })
          };
        }

        return { suggestions: [] };
      }
    });
  }

  function bindJsDocEnterHandling(editorInstance) {
    if (window.__jsDocEnterBound || !editorInstance) return;
    window.__jsDocEnterBound = true;

    editorInstance.onDidType(function (typed) {
      if (typed !== "\n") return;
      var model = editorInstance.getModel();
      if (!model || model.getLanguageId() !== "javascript") return;
      var pos = editorInstance.getPosition();
      if (!pos || pos.lineNumber < 2) return;

      var lineNo = pos.lineNumber;
      var prevLine = model.getLineContent(lineNo - 1);
      var curLine = model.getLineContent(lineNo);
      var curTrim = curLine.trim();
      if (curTrim !== "" && curTrim !== "*") return;

      var eol = model.getEOL();
      var replaceRange = {
        startLineNumber: lineNo, startColumn: 1,
        endLineNumber: lineNo, endColumn: model.getLineMaxColumn(lineNo)
      };
      var text = null;
      var col = 1;

      var opener = /^(\s*)\/\*\*?\s*$/.exec(prevLine);
      if (opener) {
        var lastLine = model.getLineCount();
        var rest = model.getValueInRange({
          startLineNumber: lineNo, startColumn: 1,
          endLineNumber: lastLine, endColumn: model.getLineMaxColumn(lastLine)
        });
        var nextClose = rest.indexOf("*/");
        var nextOpen = rest.indexOf("/*");
        var alreadyClosed = nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen);
        if (!alreadyClosed) {
          text = opener[1] + " * " + eol + opener[1] + " */";
          col = opener[1].length + 4;
        }
      }

      if (text === null && curTrim === "") {
        var cont = /^(\s*)(\/\*\*?|\*)(?!\/)/.exec(prevLine);
        var prevEnd = { lineNumber: lineNo - 1, column: model.getLineMaxColumn(lineNo - 1) };
        if (cont && isInsideBlockComment(model, prevEnd)) {
          var prefix = cont[2] === "*" ? cont[1] + "* " : cont[1] + " * ";
          text = prefix;
          col = prefix.length + 1;
        }
      }

      if (text === null) return;

      editorInstance.pushUndoStop();
      editorInstance.executeEdits("jsdoc-enter", [{ range: replaceRange, text: text }]);
      editorInstance.setPosition({ lineNumber: lineNo, column: col });
      editorInstance.pushUndoStop();
    });
  }

  function fixCommentAutoClosing(monacoInstance) {
    try {
      // Monaco's default JS/TS language configuration includes a
      // "/**" -> " */" auto-closing pair (for JSDoc blocks): typing the
      // second "*" of "/**" completes that pair's open sequence and
      // triggers the auto-insert. Re-declaring the configuration without
      // that pair — while keeping the normal bracket/quote pairs and the
      // comment-toggle shortcuts — removes it. This is safe to call more
      // than once; it's applied at a couple of different checkpoints (and
      // once more after a short delay below) because the TypeScript
      // worker initializes asynchronously and can silently re-register
      // its own configuration afterward, undoing a single early call.
      monacoInstance.languages.setLanguageConfiguration("javascript", {
        comments: { lineComment: "//", blockComment: ["/*", "*/"] },
        brackets: [["{", "}"], ["[", "]"], ["(", ")"]],
        autoClosingPairs: [
          { open: "{", close: "}" },
          { open: "[", close: "]" },
          { open: "(", close: ")" },
          { open: "'", close: "'", notIn: ["string", "comment"] },
          { open: '"', close: '"', notIn: ["string", "comment"] },
          { open: "`", close: "`", notIn: ["string", "comment"] }
        ],
        surroundingPairs: [
          { open: "{", close: "}" },
          { open: "[", close: "]" },
          { open: "(", close: ")" },
          { open: "'", close: "'" },
          { open: '"', close: '"' },
          { open: "`", close: "`" }
        ]
      });

      if (!window.__jsCommentAutoCloseFinalRetryQueued) {
        window.__jsCommentAutoCloseFinalRetryQueued = true;
        setTimeout(function () {
          fixCommentAutoClosing(monacoInstance);
        }, 2000);
      }
    } catch (err) {
      console.warn("Could not adjust comment auto-closing behavior", err);
    }
  }

  function setup(monacoInstance, editorInstance) {
    if (!monacoInstance) return;
    lastMonacoInstance = monacoInstance;
    configureDiagnostics(monacoInstance);
    loadMinecraftTypeDefinitions(monacoInstance);
    patchJavaScriptTokenizer(monacoInstance);
    fixCommentAutoClosing(monacoInstance);
    registerImportPathCompletion(monacoInstance);
    registerJsDocCompletion(monacoInstance);
    bindJsDocEnterHandling(editorInstance);

    if (!window.__jsHelperSnippetsRegistered) {
      registerCustomSnippets(monacoInstance);
      window.__jsHelperSnippetsRegistered = true;
    }
  }

  window.languageHelpers = window.languageHelpers || {};
  window.languageHelpers.javascript = {
    setup: setup,
    prepareTokenizer: patchJavaScriptTokenizer,
    // Called by files-panel.js whenever the project's file tree changes,
    // so relative imports between the project's own .js files resolve for
    // real instead of reporting "Cannot find module".
    syncProjectFiles: syncProjectFiles
  };
})();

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
  var defaultValue = "";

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
        bracketRule, lineCommentRule, blockCommentStartRule, templateStartRule, stringRule, numberRule,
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
    // live semantic squiggles (noSemanticValidation still blocks Monaco's
    // automatic adapter from asking), but it's required for the Diagnose
    // button (editor-overlays.js's runDiagnostics) to get real results
    // when it calls getSemanticDiagnostics()/getSuggestionDiagnostics()
    // directly on the worker — those calls bypass noSemanticValidation
    // entirely, but still need checkJs:true or there's simply nothing for
    // them to return regardless of being asked directly.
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
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn
        };

        var suggestions = [
          {
            label: "clog",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: "console.log(${1:value});",
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "console.log shorthand",
            range: range
          }
        ];

        return { suggestions: suggestions };
      }
    });
  }

  var MINECRAFT_TYPE_DEFS = [
    { url: "assets/languages/javascript/server.d.ts",    moduleName: "@minecraft/server",    libPath: "file:///node_modules/@minecraft/server/index.d.ts" },
    { url: "assets/languages/javascript/server-ui.d.ts", moduleName: "@minecraft/server-ui", libPath: "file:///node_modules/@minecraft/server-ui/index.d.ts" }
  ];

  // ── @minecraft/server.d.ts patch ────────────────────────────────────────
  // The bundled server.d.ts types CustomCommandRegistry.registerCommand's
  // callback return as strictly `CustomCommandResult`, but the real
  // Bedrock Script API (per Microsoft's current docs) allows the callback
  // to return nothing at all — `undefined | CustomCommandResult` — since
  // returning a result is only needed when you want to control
  // success/failure/message feedback. That mismatch was producing a false
  // "Type 'void' is not assignable to type 'CustomCommandResult'" error on
  // perfectly valid commands. Patched here, after fetch and before
  // addExtraLib, rather than hand-editing the source file — same pattern
  // already used for the manifest.json schema patch in files-panel.js, so
  // if the bundled server.d.ts is ever upgraded to a version that already
  // has this fix, the regex below simply stops matching and becomes a
  // harmless no-op instead of double-patching.
  //
  // The real declaration is multi-line with a trailing comma right after
  // the return type, immediately before the closing paren:
  //   callback: (
  //       origin: CustomCommandOrigin,
  //       ...args: any[],
  //   ) => CustomCommandResult,
  //   ): void;
  // An earlier version of this regex expected the closing paren to follow
  // CustomCommandResult with only whitespace in between, which silently
  // failed to match against that trailing comma — the optional `,?` below
  // is what was missing.
  function patchServerTypeDefs(typeText) {
    return typeText.replace(
      /(registerCommand\s*\([^;]*?=>\s*)CustomCommandResult(\s*,?\s*\))/,
      "$1CustomCommandResult | undefined$2"
    );
  }

  var TYPE_DEF_PATCHES = {
    "@minecraft/server": patchServerTypeDefs
  };

  function loadMinecraftTypeDefinitions(monacoInstance) {
    if (window.__minecraftTypesLoaded) return;
    window.__minecraftTypesLoaded = true;

    MINECRAFT_TYPE_DEFS.forEach(function (def) {
      fetch(def.url)
        .then(function (response) {
          if (!response.ok) throw new Error("HTTP " + response.status + " for " + def.url);
          return response.text();
        })
        .then(function (typeText) {
          var patch = TYPE_DEF_PATCHES[def.moduleName];
          var patchedText = patch ? patch(typeText) : typeText;
          var wrapped =
            'declare module "' + def.moduleName + '" {\n' +
            patchedText +
            '\n}\n';
          monacoInstance.languages.typescript.javascriptDefaults.addExtraLib(wrapped, def.libPath);
        })
        .catch(function (err) {
          console.warn("Could not load Minecraft type defs from " + def.url, err);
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
        var disposable = lastMonacoInstance.languages.typescript.javascriptDefaults.addExtraLib(f.content, "file:///" + f.path);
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
        var match = textBefore.match(/from\s+["']([./][^"']*)$/) || textBefore.match(/import\(\s*["']([./][^"']*)$/);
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

    if (!window.__jsHelperSnippetsRegistered) {
      registerCustomSnippets(monacoInstance);
      window.__jsHelperSnippetsRegistered = true;
    }
  }

  window.languageHelpers = window.languageHelpers || {};
  window.languageHelpers.javascript = {
    setup: setup,
    defaultValue: defaultValue,
    prepareTokenizer: patchJavaScriptTokenizer,
    // Called by files-panel.js whenever the project's file tree changes,
    // so relative imports between the project's own .js files resolve for
    // real instead of reporting "Cannot find module".
    syncProjectFiles: syncProjectFiles
  };
})();

/*
 * jsonCode-Helper.js
 * -----------------------------------------------------------------------
 * Contains logic SPECIFIC to editing JSON in the code editor — the JSON
 * counterpart to jsCode-Helper.js. Registers itself on
 * window.languageHelpers.json so main.js can call into it generically,
 * the same way it already does for the javascript helper.
 *
 * Schema RESOLUTION (which schema file applies to which JSON file, based
 * on folder path + the nearest ancestor manifest.json) lives in
 * files-panel.js, not here — that logic needs live access to the
 * file/folder tree state, which files-panel.js owns. This file only
 * handles the generic side of JSON support: baseline diagnostics config
 * and JSON snippets (filtered by the active file's context, which it asks
 * files-panel.js for).
 * -----------------------------------------------------------------------
 */

(function () {
  function configureDiagnostics(monacoInstance) {
    // Baseline options before any files are loaded. files-panel.js's
    // rebuildJsonSchemaRegistrations() overwrites the `schemas` array as
    // the file tree changes, but validate/allowComments/schemaValidation
    // stay the same throughout, so setting them once here is enough.
    monacoInstance.languages.json.jsonDefaults.setDiagnosticsOptions({
      validate: true,
      allowComments: false,
      schemaValidation: "warning",
      schemas: []
    });
  }

  // Which file context each scaffold snippet is offered in. A snippet
  // with no rule here (e.g. "format_version") is offered everywhere.
  // `c` is { name, folderName, packType } from filesPanel.getFileContext().
  var SNIPPET_RULES = {
    "new-manifest":      function (c) { return c.name === "manifest.json"; },
    "new-entity":        function (c) { return c.folderName === "entities"; },
    "new-client-entity": function (c) { return c.folderName === "entity"; },
    "new-item":          function (c) { return c.folderName === "items" && c.packType === "behavior"; },
    "new-block":         function (c) { return c.folderName === "blocks" && c.packType === "behavior"; }
  };

  function getActiveFileContext(model) {
    try {
      var filePath = decodeURIComponent(model.uri.path.replace(/^\//, ""));
      return (window.filesPanel && window.filesPanel.getFileContext && window.filesPanel.getFileContext(filePath)) || null;
    } catch (err) {
      return null;
    }
  }

  function registerJsonSnippets(monacoInstance) {
    monacoInstance.languages.registerCompletionItemProvider("json", {
      provideCompletionItems: function (model, position) {
        var word = model.getWordUntilPosition(position);
        var range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn
        };

        var suggestions = [
          {
            label: "new-manifest",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: [
              "{",
              "\t\"format_version\": 2,",
              "\t\"header\": {",
              "\t\t\"name\": \"${1:Pack Name}\",",
              "\t\t\"description\": \"${2:Pack Description}\",",
              "\t\t\"uuid\": \"${3:00000000-0000-0000-0000-000000000000}\",",
              "\t\t\"version\": [1, 0, 0],",
              "\t\t\"min_engine_version\": [1, 21, 0]",
              "\t},",
              "\t\"modules\": [",
              "\t\t{",
              "\t\t\t\"type\": \"${4|data,resources|}\",",
              "\t\t\t\"uuid\": \"${5:00000000-0000-0000-0000-000000000001}\",",
              "\t\t\t\"version\": [1, 0, 0]",
              "\t\t}",
              "\t]",
              "}"
            ].join("\n"),
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "Scaffold a new manifest.json",
            range: range
          },
          {
            label: "new-entity",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: [
              "{",
              "\t\"format_version\": \"1.21.0\",",
              "\t\"minecraft:entity\": {",
              "\t\t\"description\": {",
              "\t\t\t\"identifier\": \"${1:namespace}:${2:entity_name}\",",
              "\t\t\t\"is_spawnable\": true,",
              "\t\t\t\"is_summonable\": true,",
              "\t\t\t\"is_experimental\": false",
              "\t\t},",
              "\t\t\"components\": {",
              "\t\t\t$0",
              "\t\t}",
              "\t}",
              "}"
            ].join("\n"),
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "Scaffold a new behavior-pack entity file",
            range: range
          },
          {
            label: "new-client-entity",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: [
              "{",
              "\t\"format_version\": \"1.10.0\",",
              "\t\"minecraft:client_entity\": {",
              "\t\t\"description\": {",
              "\t\t\t\"identifier\": \"${1:namespace}:${2:entity_name}\",",
              "\t\t\t\"materials\": { \"default\": \"entity_alphatest\" },",
              "\t\t\t\"textures\": { \"default\": \"textures/entity/${2:entity_name}\" },",
              "\t\t\t\"geometry\": { \"default\": \"geometry.${2:entity_name}\" },",
              "\t\t\t\"render_controllers\": [\"controller.render.default\"]",
              "\t\t}",
              "\t}",
              "}"
            ].join("\n"),
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "Scaffold a new resource-pack client entity file",
            range: range
          },
          {
            label: "new-item",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: [
              "{",
              "\t\"format_version\": \"1.21.0\",",
              "\t\"minecraft:item\": {",
              "\t\t\"description\": {",
              "\t\t\t\"identifier\": \"${1:namespace}:${2:item_name}\"",
              "\t\t},",
              "\t\t\"components\": {",
              "\t\t\t$0",
              "\t\t}",
              "\t}",
              "}"
            ].join("\n"),
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "Scaffold a new behavior-pack item file",
            range: range
          },
          {
            label: "new-block",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: [
              "{",
              "\t\"format_version\": \"1.21.0\",",
              "\t\"minecraft:block\": {",
              "\t\t\"description\": {",
              "\t\t\t\"identifier\": \"${1:namespace}:${2:block_name}\"",
              "\t\t},",
              "\t\t\"components\": {",
              "\t\t\t$0",
              "\t\t}",
              "\t}",
              "}"
            ].join("\n"),
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "Scaffold a new behavior-pack block file",
            range: range
          },
          {
            label: "format_version",
            kind: monacoInstance.languages.CompletionItemKind.Snippet,
            insertText: "\"format_version\": \"${1:1.21.0}\"",
            insertTextRules: monacoInstance.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: "Bedrock format_version field",
            range: range
          }
        ];

        var ctx = getActiveFileContext(model);

        return {
          suggestions: suggestions.filter(function (s) {
            var rule = SNIPPET_RULES[s.label];
            return !rule || (!!ctx && rule(ctx));
          })
        };
      }
    });
  }

  function setup(monacoInstance, editorInstance) {
    if (!monacoInstance) return;
    configureDiagnostics(monacoInstance);

    if (!window.__jsonHelperSnippetsRegistered) {
      registerJsonSnippets(monacoInstance);
      window.__jsonHelperSnippetsRegistered = true;
    }
  }

  window.languageHelpers = window.languageHelpers || {};
  window.languageHelpers.json = {
    setup: setup,
    // JSON's tokenizer is Monaco's built-in one (already fine-grained
    // enough to color via the theme rules added in main.js), so there's
    // no tokenizer patch needed here — just resolve immediately, mirroring
    // the shape prepareTokenizer has on the javascript helper.
    prepareTokenizer: function () { return Promise.resolve(); }
  };
})();

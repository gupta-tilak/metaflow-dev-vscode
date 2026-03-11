/**
 * artifact-browser.provider.ts
 * ─────────────────────────────────────────────────────────────────────────
 * Stub TreeDataProvider for the Metaflow Artifact Browser sidebar view.
 * Provides the Flow → Run → Step → Task → Artifact hierarchy in the
 * VS Code Activity Bar.
 *
 * Full implementation with Metaflow Client API calls is a future feature.
 * This stub satisfies the registerTreeDataProvider() call in extension.ts
 * and shows a placeholder message when the view is opened.
 */

import * as vscode from "vscode";

export class ArtifactBrowserProvider
  implements vscode.TreeDataProvider<ArtifactNode>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<ArtifactNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly _extensionUri: vscode.Uri) {}

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: ArtifactNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ArtifactNode): vscode.ProviderResult<ArtifactNode[]> {
    if (!element) {
      // Root level — show placeholder
      const placeholder = new ArtifactNode(
        "Open a flow file and run it to browse artifacts",
        vscode.TreeItemCollapsibleState.None,
        "placeholder"
      );
      placeholder.iconPath = new vscode.ThemeIcon("info");
      return [placeholder];
    }
    return [];
  }
}

class ArtifactNode extends vscode.TreeItem {
  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly nodeKind: "flow" | "run" | "step" | "task" | "artifact" | "placeholder"
  ) {
    super(label, collapsibleState);
    this.contextValue = nodeKind;
  }
}

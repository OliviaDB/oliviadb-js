// SPDX-License-Identifier: Apache-2.0
// OliviaDB's agent memory and agent state in an n8n workflow, over the network API
// (https://docs.olivia-db.com/latest/network-api/). Interface: n8n's programmatic node,
// INodeType.execute with a credential type
// (https://docs.n8n.io/integrations/creating-nodes/build/programmatic-style-node/).
import {
  NodeApiError,
  NodeConnectionTypes,
  NodeOperationError,
  type IDataObject,
  type IExecuteFunctions,
  type INodeExecutionData,
  type INodeProperties,
  type INodeType,
  type INodeTypeDescription,
  type JsonObject,
} from "n8n-workflow";

const when = (resource: string, ...operation: string[]) => ({ show: { resource: [resource], operation } });

const text = (
  displayName: string,
  name: string,
  resource: string,
  operations: string[],
  more: Partial<INodeProperties> = {},
): INodeProperties => ({
  displayName,
  name,
  type: "string",
  default: "",
  displayOptions: when(resource, ...operations),
  ...more,
});

/** n8n programmatic workflow node exposing OliviaDB agent memory and agent state operations. */
export class OliviaDb implements INodeType {
  /** n8n node metadata, inputs, outputs, credentials, and parameter definitions. */
  description: INodeTypeDescription = {
    displayName: "OliviaDB",
    name: "oliviaDb",
    icon: "file:oliviadb.svg",
    group: ["transform"],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: "Remember, recall and keep state in OliviaDB",
    defaults: { name: "OliviaDB" },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    usableAsTool: true,
    credentials: [{ name: "oliviaDbApi", required: true }],
    properties: [
      {
        displayName: "Resource",
        name: "resource",
        type: "options",
        noDataExpression: true,
        options: [
          { name: "Memory", value: "memory" },
          { name: "State", value: "state" },
        ],
        default: "memory",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: { show: { resource: ["memory"] } },
        options: [
          { name: "Recall", value: "recall", action: "Recall context for a task" },
          { name: "Remember", value: "remember", action: "Remember an episode" },
        ],
        default: "recall",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: { show: { resource: ["state"] } },
        options: [
          { name: "Delete", value: "delete", action: "Delete a document" },
          { name: "Get", value: "get", action: "Get a document" },
          { name: "Put", value: "put", action: "Create or replace a document" },
          { name: "Search", value: "search", action: "Search documents" },
        ],
        default: "get",
      },
      text("Query", "query", "memory", ["recall"], { required: true }),
      {
        displayName: "Token Budget",
        name: "budget",
        type: "number",
        default: 1000,
        displayOptions: when("memory", "recall"),
      },
      text("Text", "text", "memory", ["remember"], { required: true }),
      text("Thread", "thread", "memory", ["remember"], { default: "n8n", required: true }),
      text("Step ID", "stepId", "memory", ["remember"], {
        default: "={{$execution.id}}-{{$prevNode.name}}-{{$itemIndex}}",
        description: "Writes with the same step ID are stored once",
        required: true,
      }),
      text("Entities", "entities", "memory", ["remember"], { description: "Names, separated by commas" }),
      text("Namespace", "namespace", "state", ["delete", "get", "put", "search"], {
        description: "Levels separated by slashes, such as users/ann",
        required: true,
      }),
      text("Key", "key", "state", ["delete", "get", "put"], { required: true }),
      {
        displayName: "Value",
        name: "value",
        type: "json",
        default: "{}",
        displayOptions: when("state", "put"),
      },
      text("Indexed Fields", "index", "state", ["put"], {
        description: "Fields of the value to search by, separated by commas",
      }),
      text("Query", "searchQuery", "state", ["search"]),
      {
        displayName: "Limit",
        name: "limit",
        type: "number",
        typeOptions: { minValue: 1 },
        default: 50,
        description: "Max number of results to return",
        displayOptions: when("state", "search"),
      },
    ],
  };

  /** Execute the configured OliviaDB memory or state operation for each incoming n8n item. */
  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const out: INodeExecutionData[] = [];
    const { url } = await this.getCredentials<{ url: string }>("oliviaDbApi");
    const list = (s: string, by: string) =>
      s
        .split(by)
        .map((x) => x.trim())
        .filter(Boolean);

    for (let i = 0; i < items.length; i++) {
      const param = (name: string) => this.getNodeParameter(name, i) as string;
      try {
        const operation = `${param("resource")}.${param("operation")}`;
        let path: string;
        let body: IDataObject;
        if (operation === "memory.recall") {
          path = "/v1/memory/recall";
          body = { query: param("query"), budget: this.getNodeParameter("budget", i) };
        } else if (operation === "memory.remember") {
          path = "/v1/memory/remember";
          body = {
            text: param("text"),
            thread: param("thread"),
            step_id: param("stepId"),
            entities: list(param("entities"), ","),
          };
        } else {
          path = `/v1/state/${param("operation")}`;
          // Every level must say something: `users/{{ $json.user }}` with an empty user would
          // otherwise name `users`, and a search would cover every user's documents.
          const namespace = param("namespace")
            .split("/")
            .map((x) => x.trim());
          if (!namespace.every(Boolean)) {
            throw new NodeOperationError(this.getNode(), "Namespace has an empty level", { itemIndex: i });
          }
          if (operation === "state.search") {
            body = {
              namespace_prefix: namespace,
              query: param("searchQuery") || null,
              limit: this.getNodeParameter("limit", i),
            };
          } else if (operation === "state.put") {
            const raw = this.getNodeParameter("value", i);
            let value: IDataObject;
            try {
              value = (typeof raw === "string" ? JSON.parse(raw) : raw) as IDataObject;
            } catch {
              throw new NodeOperationError(this.getNode(), "Value is not JSON", { itemIndex: i });
            }
            const index = list(param("index"), ",");
            body = {
              namespace,
              key: param("key"),
              value: value,
              ...(index.length ? { index } : {}),
            };
          } else {
            body = { namespace, key: param("key") };
          }
        }
        let answer: IDataObject;
        try {
          answer = (await this.helpers.httpRequestWithAuthentication.call(this, "oliviaDbApi", {
            method: "POST",
            baseURL: url,
            url: path,
            body,
            json: true,
            // A redirect is an error: followed, a POST can arrive as a GET without its body.
            disableFollowRedirect: true,
          })) as IDataObject;
        } catch (error) {
          throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
        }
        // A search gives one item per document.
        const rows = operation === "state.search" ? (answer.items as IDataObject[]) : [answer];
        for (const json of rows) out.push({ json, pairedItem: { item: i } });
      } catch (error) {
        if (!this.continueOnFail()) {
          throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
        }
        out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
      }
    }
    return [out];
  }
}

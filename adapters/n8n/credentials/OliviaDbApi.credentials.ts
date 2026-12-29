// SPDX-License-Identifier: Apache-2.0
import type {
  IAuthenticateGeneric,
  Icon,
  ICredentialTestRequest,
  ICredentialType,
  INodeProperties,
} from "n8n-workflow";

/** n8n credential type storing the OliviaDB server URL and API key for workflow nodes. */
export class OliviaDbApi implements ICredentialType {
  /** Internal credential identifier expected by n8n. */
  name = "oliviaDbApi";
  /** Human-readable credential name shown in the n8n editor. */
  displayName = "OliviaDB API";
  /** Icon asset for the n8n editor. */
  icon: Icon = "file:oliviadb.svg";
  /** Link to the OliviaDB adapter documentation. */
  documentationUrl = "https://docs.olivia-db.com/latest/framework-adapters/";
  /** Credential input fields displayed by n8n (`url` and `apiKey`). */
  properties: INodeProperties[] = [
    {
      displayName: "Server URL",
      name: "url",
      type: "string",
      default: "",
      placeholder: "https://oliviadb.example.com:8443",
      description: "For a private certificate authority set NODE_EXTRA_CA_CERTS to its PEM file where n8n runs",
      required: true,
    },
    {
      displayName: "API Key",
      name: "apiKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "A key with the read and write scopes, never an admin key",
      required: true,
    },
  ];
  /** Header authentication definition injecting the API key as a Bearer token. */
  authenticate: IAuthenticateGeneric = {
    type: "generic",
    properties: { headers: { Authorization: "=Bearer {{$credentials.apiKey}}" } },
  };
  /** Connectivity test request sent by n8n when validating credentials. */
  test: ICredentialTestRequest = {
    request: {
      baseURL: "={{$credentials.url}}",
      url: "/v1/state/namespaces",
      method: "POST",
      body: { limit: 1 },
    },
  };
}

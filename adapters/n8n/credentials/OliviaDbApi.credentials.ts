// SPDX-License-Identifier: Apache-2.0
import type {
  IAuthenticateGeneric,
  Icon,
  ICredentialTestRequest,
  ICredentialType,
  INodeProperties,
} from "n8n-workflow";

export class OliviaDbApi implements ICredentialType {
  name = "oliviaDbApi";
  displayName = "OliviaDB API";
  icon: Icon = "file:oliviadb.svg";
  documentationUrl = "https://docs.olivia-db.com/latest/framework-adapters/";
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
  authenticate: IAuthenticateGeneric = {
    type: "generic",
    properties: { headers: { Authorization: "=Bearer {{$credentials.apiKey}}" } },
  };
  test: ICredentialTestRequest = {
    request: {
      baseURL: "={{$credentials.url}}",
      url: "/v1/state/namespaces",
      method: "POST",
      body: { limit: 1 },
    },
  };
}

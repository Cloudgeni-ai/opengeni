import type { InteractionPlacement } from "./common";
import type { InteractionCredentialAuthorityRef } from "./sign-in-types";

export type NetworkRouteConfiguration =
  | { kind: "direct" }
  | {
      kind: "proxy";
      protocol: "http" | "https" | "socks5";
      host: string;
      port: number;
      credential: InteractionCredentialAuthorityRef | null;
    }
  | {
      kind: "managed";
      providerId: string;
      routeId: string;
      egressClass: "datacenter" | "residential" | "isp";
      region: string | null;
      credential: InteractionCredentialAuthorityRef | null;
    }
  | { kind: "tunnel"; placement: InteractionPlacement; tunnelId: string };

export type NetworkRouteConsistency = {
  dns: "placement" | "proxy" | "provider";
  expectedPublicIp: string | null;
  expectedRegion: string | null;
  locale: string | null;
  timezone: string | null;
  geolocation: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
  } | null;
  webRtc: "default" | "disable_non_proxied_udp" | "proxy_only";
  stability: "session" | "sticky" | "persistent";
};

export type NetworkRoute = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  status: "active" | "archived";
  configuration: NetworkRouteConfiguration;
  consistency: NetworkRouteConsistency;
  version: number;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type NetworkRouteListResponse = { revision: number; routes: NetworkRoute[] };

export type CreateNetworkRouteRequest = {
  operationId: string;
  name: string;
  configuration: NetworkRouteConfiguration;
  consistency: NetworkRouteConsistency;
};

export type UpdateNetworkRouteRequest = {
  operationId: string;
  expectedVersion: number;
  name?: string | undefined;
  status?: "active" | "archived" | undefined;
  configuration?: NetworkRouteConfiguration | undefined;
  consistency?: NetworkRouteConsistency | undefined;
};

export type NetworkRouteMutationResponse = {
  route: NetworkRoute;
  operationId: string;
  replayed: boolean;
};

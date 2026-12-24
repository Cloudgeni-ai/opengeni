export const ORG_NAME = "Acme Robotics";
export const OWNER = { name: "Bendik Hansen", email: "bendik@acme.dev" };
type Person = {
  key: string;
  name: string;
  email: string;
  role: "owner" | "admin" | "member";
  state: "active" | "pending" | "suspended";
};
export const PEOPLE: Person[] = [
  {
    key: "maria",
    name: "Maria Chen",
    email: "maria@acme.dev",
    role: "admin",
    state: "active",
  },
  {
    key: "jonas",
    name: "Jonas Berg",
    email: "jonas@acme.dev",
    role: "member",
    state: "active",
  },
  {
    key: "aiko",
    name: "Aiko Tanaka",
    email: "aiko@acme.dev",
    role: "member",
    state: "active",
  },
  {
    key: "tom",
    name: "Tom Eriksen",
    email: "tom@acme.dev",
    role: "member",
    state: "suspended",
  },
  {
    key: "priya",
    name: "Priya Nair",
    email: "priya@acme.dev",
    role: "member",
    state: "pending",
  },
];

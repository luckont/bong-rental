import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";
import { FIREBASE_CONFIG } from "./config.js";

const app = initializeApp(FIREBASE_CONFIG);
export const db = getFirestore(app);

export const COLLECTIONS = {
  dresses: "dresses",
  orders: "orders",
  customers: "customers",
  fittings: "fittings",
  logs: "logs",
  settings: "settings"
};

export function listenCollection(colName, onUpdate, onError) {
  return onSnapshot(
    collection(db, colName),
    (snap) => {
      const items = [];
      snap.forEach((d) => items.push({ id: d.id, ...d.data() }));
      onUpdate(items);
    },
    onError
  );
}

export function listenSettings(onUpdate, onError) {
  return onSnapshot(
    doc(db, COLLECTIONS.settings, "general"),
    (snap) => {
      if (snap.exists()) onUpdate(snap.data());
    },
    onError
  );
}

export async function saveDoc(colName, id, data) {
  await setDoc(doc(db, colName, String(id)), {
    ...data,
    updatedAt: new Date().toISOString()
  });
}

export async function removeDoc(colName, id) {
  await deleteDoc(doc(db, colName, String(id)));
}
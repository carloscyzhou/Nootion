import { createContext, useContext } from "react";

/** Whether what is drawn is on screen: false in the page of a tab kept behind the one shown (TabPanes.tsx). */
export const ShownContext = createContext(true);

/** For what acts on the whole window (keyboard, palette, panels): only the page on screen does. */
export const useShown = () => useContext(ShownContext);

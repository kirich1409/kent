export function installBrowserSetRangeText(input: HTMLTextAreaElement): void {
  const trackedValue = Object.getOwnPropertyDescriptor(input, "value");
  if (trackedValue === undefined) throw new Error("Expected React to track the controlled textarea value.");
  const setRangeText = input.setRangeText.bind(input);
  Object.defineProperty(input, "setRangeText", {
    configurable: true,
    value: (...args: Parameters<HTMLTextAreaElement["setRangeText"]>) => {
      const [replacement, start, , selectionMode] = args;
      // Browsers update the native value internally; Happy DOM routes through React's tracked setter.
      if (!Reflect.deleteProperty(input, "value"))
        throw new Error("Could not restore the native textarea value setter.");
      try {
        setRangeText(...args);
        if (selectionMode === "end") {
          // Happy DOM computes "end" from the whole value, not the inserted text.
          const caret = start + replacement.length;
          input.setSelectionRange(caret, caret);
        }
      } finally {
        Object.defineProperty(input, "value", trackedValue);
      }
    },
  });
}

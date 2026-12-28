export const validateCommand = (command: ReadonlyArray<string>) => {
  if (!command[0] || command.some(argument => argument.includes('\0'))) {
    throw new TypeError('Expected a non-empty command without NUL arguments.')
  }
}

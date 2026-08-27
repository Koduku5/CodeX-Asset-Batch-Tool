export const bindConnectionStreams = (connection) => {
  const handlers = {
    stdoutData: (chunk) => connection.handleStdoutData(chunk),
    stdoutEnd: () => connection.handleStdoutEnd(),
    stdoutClose: () => connection.handleStdoutClose(),
    stdoutError: (cause) => connection.failConnection(
      'APP_SERVER_STDOUT_ERROR',
      'Codex App Server stdout failed',
      { cause }
    ),
    outputError: (cause) => connection.failConnection(
      'APP_SERVER_STDIN_ERROR',
      'Codex App Server stdin failed',
      { cause }
    ),
    stderrData: (chunk) => connection.handleStderrData(chunk),
    childExit: (code, signal) => { connection.processExit = { code, signal }; },
    childClose: (code, signal) => connection.handleProcessClose(code, signal),
    childError: (cause) => connection.failConnection(
      'APP_SERVER_PROCESS_ERROR',
      'Codex App Server process failed',
      { cause }
    )
  };
  connection.input.on('data', handlers.stdoutData);
  connection.input.on('end', handlers.stdoutEnd);
  connection.input.on('close', handlers.stdoutClose);
  connection.input.on('error', handlers.stdoutError);
  connection.output.on?.('error', handlers.outputError);
  connection.errorInput?.on?.('data', handlers.stderrData);
  connection.child?.on?.('exit', handlers.childExit);
  connection.child?.on?.('close', handlers.childClose);
  connection.child?.on?.('error', handlers.childError);

  return () => {
    connection.input.removeListener?.('data', handlers.stdoutData);
    connection.input.removeListener?.('end', handlers.stdoutEnd);
    connection.input.removeListener?.('close', handlers.stdoutClose);
    connection.input.removeListener?.('error', handlers.stdoutError);
    connection.output.removeListener?.('error', handlers.outputError);
    connection.errorInput?.removeListener?.('data', handlers.stderrData);
    connection.child?.removeListener?.('exit', handlers.childExit);
    connection.child?.removeListener?.('close', handlers.childClose);
    connection.child?.removeListener?.('error', handlers.childError);
  };
};

// Define parameter meaning independently from any concrete request or expected value.
export function describeBindings(request) {
  if (Object.hasOwn(request.args, 'employee'))
    return request.prompt + '\n$employee identifies an employee by ID.'
  if (Object.hasOwn(request.args, 'team'))
    return request.prompt + '\n$team is the display name of a team.'
  return request.prompt
}

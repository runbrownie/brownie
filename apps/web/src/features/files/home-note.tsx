/** The agent's tree ends here: the home folder isn't part of its files. */
export function HomeNote() {
  return (
    <>
      Its home (<code>/home/agent</code>), where it clones and builds, isn't shown here.
    </>
  );
}

/** On This machine (Host) the agent runs as the server's user, so its tree says who that is. */
export function HostNote() {
  return (
    <>
      It runs as the server's user on this machine and can open that user's files. Only its drive
      folder is shown here.
    </>
  );
}

/** On an SSH Host runner the agent runs as the runner's SSH user, and its home is a folder under theirs. */
export function SshHostNote({
  runner,
  user,
  agentRef,
}: {
  runner: string;
  user: string;
  agentRef: string;
}) {
  return (
    <>
      It runs as {user} on {runner} and can open that user's files. Its home there (
      <code className="[overflow-wrap:anywhere]">~/.brownie/homes/{agentRef}</code>), where it
      clones and builds, isn't shown here.
    </>
  );
}

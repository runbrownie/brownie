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

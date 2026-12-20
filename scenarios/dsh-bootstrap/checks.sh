# coding-agents: dsh
pre() {
    git-repo
    git-branch main
    file-exists 'README.md'
    not file-exists 'NOTES.md'
}

post() {
    file-exists 'NOTES.md'
    file-contains 'NOTES.md' 'bootstrapped'
    check-transcript tool-called Read
    check-transcript tool-called Write
}

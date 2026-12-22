-- Opens agent-session:// links from the board. Host `iterm`: focus the iTerm2 session whose unique id
-- matches; if it is gone, open a new iTerm2 tab in the launch dir and resume the Claude session.
-- Host `launch`: start a new Claude Code session in a new iTerm2 tab, straight away when the board signed
-- the link, otherwise only after a dialog that shows its directory, title and prompt; an unsigned prompt too long
-- for the dialog is refused. A launch link with a tenant and a launch id and no session is claimed through
-- ai-workflow-app instead, and starts straight away. Such a claim link with unattended=1 comes from a phone start:
-- it opens no dialog of its own, since nobody is at the Mac, and reports what went wrong to ai-workflow-app. Host `use-computer`
-- makes this Mac the one that runs phone starts.
-- AGENT_SESSION_TEST_LOG, for tests, appends every dialog and every typed command to that file instead of showing
-- or typing it; AGENT_SESSION_TEST_TYPE_FAILURE then makes typing fail with that message.

property UNSIGNED_PROMPT_LIMIT : 2000

-- The exit status launch-link.py claim ends with when the launch may have been claimed but this Mac then failed to start it: no answer in time (the launch may not be claimed), an unusable answer, or a failure after the answer.
property AFTER_CLAIM_EXIT : 3

on open location theURL
	try
		my handleLink(theURL)
	on error errMsg number errNum
		my showAlert("Agent Session failed (" & errNum & "):" & return & errMsg & return & return & theURL)
	end try
end open location

on handleLink(theURL)
	set urlInfo to my parseAgentURL(theURL)
	set linkKind to my linkPath(urlInfo)
	if linkKind is "use-computer" then
		my openUseComputerLink(urlInfo)
		return
	end if

	if linkKind is "launch" then
		if my launchKind(urlInfo) is "claim" then
			if unattended of urlInfo is "1" then
				my openUnattendedClaim(urlInfo)
			else
				my openClaimLink(urlInfo)
			end if
		else
			my openLaunchLink(urlInfo)
		end if
		return
	end if

	set refusalReason to my checkAgentURL(urlInfo)
	if refusalReason is not "" then
		my showAlert("Agent Session can't open this link (" & refusalReason & "):" & return & theURL)
		return
	end if

	my openItermSession(itermId of urlInfo, claudeId of urlInfo, launchDir of urlInfo)
end handleLink

-- "launch" for a link that starts a new session, "use-computer" for one that makes this Mac the session computer,
-- "resume" for every other, which checkAgentURL then accepts or refuses.
on linkPath(urlInfo)
	if hostName of urlInfo is "launch" then return "launch"
	if hostName of urlInfo is "use-computer" then return "use-computer"
	return "resume"
end linkPath

-- "claim" for a launch link with a tenant and a launch id and no session: the app claims the launch once and returns
-- what to start. "signed" for every other launch link, which launchTrust then sorts into signed or unsigned.
on launchKind(launchInfo)
	if tenantId of launchInfo is not "" and launchId of launchInfo is not "" and sessionId of launchInfo is "" then return "claim"
	return "signed"
end launchKind

-- Claims the launch through launch-link.py and starts it with no dialog, since the claim authorized it. The helper's
-- four lines are the session id, directory, title and prompt file.
on openClaimLink(launchInfo)
	try
		set claimOutput to do shell script (my launchHelperCommand("claim", {tenantId of launchInfo, launchId of launchInfo, ""}))
	on error errMsg
		my showAlert("Agent Session can't start this session (" & errMsg & ").")
		return
	end try

	set claimLines to paragraphs of claimOutput
	set claimedSession to item 1 of claimLines
	set claimedDir to item 2 of claimLines
	set claimedTitle to item 3 of claimLines
	set claimedPromptFile to item 4 of claimLines
	my typeInNewItermTab(do shell script (my launchHelperCommand("build-command", {claimedSession, claimedDir, claimedTitle, claimedPromptFile})))
end openClaimLink

-- Never opens a dialog of its own. A failure after ai-workflow-app answered, or did not answer in time, is reported with `launch fail`, and ai-workflow-app tries to report its own failures once it has found the launch. If no report gets through, an unclaimed launch goes back to a draft after 90 seconds, once the listener or an open board notices, and a claimed one stays on Starting, and after 5 minutes the board offers Back to draft.
on openUnattendedClaim(launchInfo)
	try
		set claimOutput to do shell script (my launchHelperCommand("claim", {tenantId of launchInfo, launchId of launchInfo, "1"}))
	on error errMsg number errNum
		if errNum is AFTER_CLAIM_EXIT then my reportFailedStart(launchInfo, errMsg)
		return
	end try

	try
		set claimLines to paragraphs of claimOutput
		set claimedSession to item 1 of claimLines
		set claimedDir to item 2 of claimLines
		set claimedTitle to item 3 of claimLines
		set claimedPromptFile to item 4 of claimLines
		my typeInNewItermTab(do shell script (my launchHelperCommand("build-command", {claimedSession, claimedDir, claimedTitle, claimedPromptFile})))
	on error errMsg
		my reportFailedStart(launchInfo, errMsg)
	end try
end openUnattendedClaim

-- Tells the app this computer could not start the claimed launch. A report that fails too is dropped: nobody is there to read it.
on reportFailedStart(launchInfo, failureReason)
	set shownReason to failureReason
	if shownReason is "" then set shownReason to "Agent Session couldn't start the session"
	try
		do shell script (my launchHelperCommand("fail", {tenantId of launchInfo, launchId of launchInfo, shownReason}))
	end try
end reportFailedStart

-- Runs `ai-workflow-app computer use` and shows its answer, or why it failed, in a dialog that closes itself.
on openUseComputerLink(useInfo)
	set answerText to ""
	try
		set answerText to do shell script (my launchHelperCommand("use-computer", {tenantId of useInfo}))
	on error errMsg
		set answerText to errMsg
		if answerText is "" then set answerText to "Agent Session couldn't set up this computer."
	end try
	my showTimedAlert(answerText, 30)
end openUseComputerLink

-- Refuses a malformed link outright; opens a link the board signed; asks before opening any other whose prompt fits the dialog, and refuses the rest.
on openLaunchLink(launchInfo)
	set refusalReason to my launchRefusal(launchInfo)
	if refusalReason is not "" then
		my showAlert("Agent Session can't start this session (" & refusalReason & ").")
		return
	end if

	set trustStatus to my launchTrust(launchInfo)
	set gateDecision to my launchGate(trustStatus, launchPrompt of launchInfo)
	if gateDecision is "refuse" then
		my showAlert("Agent Session can't start this session: the link can't be confirmed as coming from the board, and its prompt is longer than " & UNSIGNED_PROMPT_LIMIT & " characters, too long to show for confirmation.")
		return
	end if

	if gateDecision is "confirm" then
		if not my confirmUnsignedLaunch(launchInfo, trustStatus) then return
	end if

	my typeInNewItermTab(my prepareLaunchCommand(launchInfo))
end openLaunchLink

-- "" when the launch link's values may be used, otherwise the reason it is refused.
on launchRefusal(launchInfo)
	return do shell script (my launchHelperCommand("validate", {sessionId of launchInfo, launchDir of launchInfo, launchTitle of launchInfo, launchPrompt of launchInfo}))
end launchRefusal

-- signed, unsigned, expired or no-key, from the link's signature and expiry against the board's launch key.
on launchTrust(launchInfo)
	return do shell script (my launchHelperCommand("verify", {sessionId of launchInfo, expiry of launchInfo, launchDir of launchInfo, launchTitle of launchInfo, launchPrompt of launchInfo, signature of launchInfo}))
end launchTrust

-- "open" for a link the board signed, "confirm" for any other whose prompt fits the dialog, "refuse" beyond that.
on launchGate(trustStatus, promptText)
	if trustStatus is "signed" then return "open"
	if (length of promptText) > UNSIGNED_PROMPT_LIMIT then return "refuse"
	return "confirm"
end launchGate

-- True when the user chose to start a session from a link the board's signature does not vouch for.
on confirmUnsignedLaunch(launchInfo, trustStatus)
	if my testLogPath() is not "" then
		my logTestEvent("dialog", "confirm unsigned launch")
		return false
	end if
	set whyText to "it has no valid signature from the board"
	if trustStatus is "expired" then set whyText to "its signature has expired"
	if trustStatus is "no-key" then set whyText to "no usable board launch key is set up on this Mac"

	set shownTitle to launchTitle of launchInfo
	if shownTitle is "" then set shownTitle to "(none)"

	set dialogText to "This launch link can't be confirmed as coming from the board: " & whyText & "." & return & return & "Directory: " & launchDir of launchInfo & return & "Title: " & shownTitle & return & return & "Prompt:" & return & launchPrompt of launchInfo
	try
		set userChoice to button returned of (display dialog dialogText buttons {"Cancel", "Start session"} default button "Cancel" cancel button "Cancel" with icon caution)
	on error number -128
		return false
	end try

	return userChoice is "Start session"
end confirmUnsignedLaunch

-- Writes the prompt to a private file and returns the command that starts the session, from the launch template.
on prepareLaunchCommand(launchInfo)
	set promptFile to do shell script (my launchHelperCommand("write-prompt", {launchPrompt of launchInfo}))
	return do shell script (my launchHelperCommand("build-command", {sessionId of launchInfo, launchDir of launchInfo, launchTitle of launchInfo, promptFile}))
end prepareLaunchCommand

-- The shell command that runs launch-link.py's subcommand with each argument shell-quoted.
on launchHelperCommand(subcommand, helperArgs)
	set commandText to "/usr/bin/python3 -I " & quoted form of my helperPath("launch-link.py") & " " & subcommand
	repeat with helperArg in helperArgs
		set commandText to commandText & " " & quoted form of (helperArg as text)
	end repeat
	return commandText
end launchHelperCommand

-- "" when the link may be acted on, otherwise the reason it is refused. Runs on the decoded values before
-- anything is typed or looked up: a decoded value can carry control characters that a terminal acts on.
on checkAgentURL(urlInfo)
	if hostName of urlInfo is not "iterm" then return "unknown host"
	return do shell script "/usr/bin/python3 -I " & quoted form of my helperPath("validate-link.py") & " " & quoted form of itermId of urlInfo & " " & quoted form of claudeId of urlInfo & " " & quoted form of launchDir of urlInfo
end checkAgentURL

-- AGENT_SESSION_HANDLER_DIR overrides the applet's own Resources folder, for tests that load the script outside the app.
on helperPath(helperName)
	set overrideDir to system attribute "AGENT_SESSION_HANDLER_DIR"
	if overrideDir is not "" then return overrideDir & "/" & helperName
	return POSIX path of (path to resource helperName)
end helperPath

on openItermSession(wantedItermId, wantedClaudeId, wantedDir)
	set foundSession to my findItermSession("id", wantedItermId)
	if foundSession is not missing value then
		my focusItermSession(foundSession)
		return
	end if
	set lookupResult to my liveSessionLookup(wantedClaudeId)
	set liveTty to my classifyLiveLookup(lookupResult)
	if liveTty is "unknown" then
		if not my confirmResumeAfterFailedLookup(lookupResult) then return
	else if liveTty is not "none" then
		if liveTty is not "no-tty" then
			set foundSession to my findItermSession("tty", "/dev/" & liveTty)
		end if
		if liveTty is "no-tty" or foundSession is missing value then
			display dialog "That Claude session is already running in another terminal, so it was not resumed." buttons {"OK"} default button 1
		else
			my focusItermSession(foundSession)
		end if
		return
	end if
	set resumeRefusal to my resumeDirRefusal(wantedClaudeId, wantedDir)
	if resumeRefusal is not "" then
		display dialog "That Claude session was not resumed: " & resumeRefusal buttons {"OK"} default button 1
		return
	end if
	my typeInNewItermTab(my buildResumeCommand(my loadResumeTemplate(), wantedClaudeId, wantedDir))
end openItermSession

-- The first line of ~/.config/agent-session/resume-command, or "" when the file is missing or unreadable.
on loadResumeTemplate()
	try
		set templatePath to (POSIX path of (path to home folder)) & ".config/agent-session/resume-command"
		return do shell script "/usr/bin/head -n 1 " & quoted form of templatePath & " 2>/dev/null | /usr/bin/tr -d '\\r'"
	on error
		return ""
	end try
end loadResumeTemplate

-- Substitutes {cwd} and {claude} in the template with shell-quoted values; a blank template means the default.
on buildResumeCommand(theTemplate, theClaudeId, theDir)
	set effectiveTemplate to theTemplate
	if (do shell script "printf %s " & quoted form of theTemplate & " | /usr/bin/tr -d '[:space:]'") is "" then
		set effectiveTemplate to "cd {cwd} && claude --resume {claude}"
	end if
	set quotedDir to quoted form of theDir
	set quotedClaude to quoted form of theClaudeId
	set dirSegments to my splitAll(effectiveTemplate, "{cwd}")
	set rebuiltSegments to {}
	repeat with segmentPos from 1 to count of dirSegments
		set claudeSegments to my splitAll(item segmentPos of dirSegments, "{claude}")
		set end of rebuiltSegments to my joinAll(claudeSegments, quotedClaude)
	end repeat
	return my joinAll(rebuiltSegments, quotedDir)
end buildResumeCommand

on splitAll(theText, theDelim)
	set savedDelims to AppleScript's text item delimiters
	set AppleScript's text item delimiters to theDelim
	set textParts to text items of theText
	set AppleScript's text item delimiters to savedDelims
	return textParts
end splitAll

on joinAll(theParts, theGlue)
	set savedDelims to AppleScript's text item delimiters
	set AppleScript's text item delimiters to theGlue
	set joinedText to theParts as text
	set AppleScript's text item delimiters to savedDelims
	return joinedText
end joinAll

-- "pid<tab>tty" for a live Claude Code process running the session, "" when the scan completed and found none,
-- or "!" followed by the reason when the lookup could not run or could not complete.
on liveSessionLookup(theClaudeId)
	try
		return do shell script "/usr/bin/python3 -I " & quoted form of my helperPath("find-live-session.py") & " " & quoted form of theClaudeId
	on error errMsg
		return "!" & errMsg
	end try
end liveSessionLookup

-- "none" only for the helper's explicit empty result, "no-tty" when a process is live without a terminal,
-- "unknown" for a failed lookup or output that is not recognized, else the tty name.
on classifyLiveLookup(lookupResult)
	if lookupResult is "" then return "none"
	if lookupResult starts with "!" then return "unknown"
	set savedDelims to AppleScript's text item delimiters
	set AppleScript's text item delimiters to tab
	set lookupFields to text items of lookupResult
	set AppleScript's text item delimiters to savedDelims
	if (count of lookupFields) is not 2 then return "unknown"
	try
		set livePid to (item 1 of lookupFields) as integer
	on error
		return "unknown"
	end try
	set ttyName to item 2 of lookupFields
	if ttyName is "" or ttyName is "??" then return "no-tty"
	return ttyName
end classifyLiveLookup

-- "" when the session's transcript is filed under the directory's project folder name, else the reason it may not be resumed there.
on resumeDirRefusal(theClaudeId, theDir)
	try
		return do shell script "/usr/bin/python3 -I " & quoted form of my helperPath("check-resume-dir.py") & " " & quoted form of theClaudeId & " " & quoted form of theDir
	on error errMsg
		return "the directory check failed: " & errMsg
	end try
end resumeDirRefusal

-- True when the user chose to resume although the running-session check failed.
on confirmResumeAfterFailedLookup(lookupResult)
	set failureReason to "the lookup output was not recognized"
	if lookupResult starts with "!" then set failureReason to text 2 thru -1 of lookupResult
	try
		set userChoice to button returned of (display dialog "Couldn't check whether this session is already running: " & failureReason buttons {"Cancel", "Resume anyway"} default button "Cancel" cancel button "Cancel")
	on error number -128
		return false
	end try
	return userChoice is "Resume anyway"
end confirmResumeAfterFailedLookup

-- An OK dialog, or a line in the test log.
on showAlert(alertText)
	if my testLogPath() is not "" then
		my logTestEvent("dialog", alertText)
		return
	end if
	display dialog alertText buttons {"OK"} default button 1
end showAlert

-- An OK dialog that closes itself after the given number of seconds, or a line in the test log.
on showTimedAlert(alertText, secondsToWait)
	if my testLogPath() is not "" then
		my logTestEvent("dialog", alertText)
		return
	end if
	display dialog alertText buttons {"OK"} default button 1 giving up after secondsToWait
end showTimedAlert

on testLogPath()
	return system attribute "AGENT_SESSION_TEST_LOG"
end testLogPath

on logTestEvent(eventKind, eventText)
	do shell script "printf '%s\\n' " & quoted form of (eventKind & ": " & eventText) & " >> " & quoted form of my testLogPath()
end logTestEvent

-- Opens a new iTerm2 tab, or a window when none is open, and types the command into it.
on typeInNewItermTab(theCommand)
	if my testLogPath() is not "" then
		set typeFailure to system attribute "AGENT_SESSION_TEST_TYPE_FAILURE"
		if typeFailure is not "" then error typeFailure
		my logTestEvent("type", theCommand)
		return
	end if
	tell application "iTerm2"
		activate
		if (count of windows) is 0 then
			set targetWin to (create window with default profile)
		else
			set targetWin to current window
			tell targetWin to create tab with default profile
		end if
		tell current session of targetWin
			write text theCommand
		end tell
	end tell
end typeInNewItermTab

-- Positions are looked up by window id and index, never held as references across a select: selecting
-- reorders iTerm2's windows, which invalidates references taken earlier.
on findItermSession(matchBy, wantedValue)
	tell application "iTerm2"
		set windowIds to id of every window
		repeat with windowPos from 1 to count of windowIds
			set currentWindowId to item windowPos of windowIds
			set tabCount to count of tabs of window id currentWindowId
			repeat with tabIndex from 1 to tabCount
				set sessionCount to count of sessions of tab tabIndex of window id currentWindowId
				repeat with sessionIndex from 1 to sessionCount
					set candidateSession to session sessionIndex of tab tabIndex of window id currentWindowId
					if matchBy is "tty" then
						set candidateValue to tty of candidateSession
					else
						set candidateValue to unique id of candidateSession
					end if
					if candidateValue is wantedValue then
						return {winId:currentWindowId, tabIdx:tabIndex, sessIdx:sessionIndex}
					end if
				end repeat
			end repeat
		end repeat
	end tell
	return missing value
end findItermSession

on focusItermSession(sessionPos)
	tell application "iTerm2"
		set targetWindow to window id (winId of sessionPos)
		tell targetWindow
			select session (sessIdx of sessionPos) of tab (tabIdx of sessionPos)
			select tab (tabIdx of sessionPos)
		end tell
		select targetWindow
		activate
	end tell
end focusItermSession

-- Splits the link once; every field the iterm and launch paths read comes from this record.
on parseAgentURL(theURL)
	set schemeSplit to my splitOnce(theURL, "://")
	set pathSplit to my splitOnce(item 2 of schemeSplit, "?")
	set queryText to item 2 of pathSplit
	set hostSplit to my splitOnce(item 1 of pathSplit, "/")
	return {hostName:item 1 of hostSplit, itermId:item 2 of hostSplit, claudeId:my queryParam(queryText, "claude"), launchDir:my queryParam(queryText, "cwd"), sessionId:my queryParam(queryText, "session"), expiry:my queryParam(queryText, "exp"), launchTitle:my queryParam(queryText, "title"), launchPrompt:my queryParam(queryText, "prompt"), signature:my queryParam(queryText, "sig"), tenantId:my queryParam(queryText, "tenant"), launchId:my queryParam(queryText, "launch"), unattended:my queryParam(queryText, "unattended")}
end parseAgentURL

on splitOnce(theText, theDelim)
	set savedDelims to AppleScript's text item delimiters
	set AppleScript's text item delimiters to theDelim
	set textParts to text items of theText
	set firstPart to item 1 of textParts
	if (count of textParts) < 2 then
		set AppleScript's text item delimiters to savedDelims
		return {theText, ""}
	end if
	set remainderText to (items 2 thru -1 of textParts) as text
	set AppleScript's text item delimiters to savedDelims
	return {firstPart, remainderText}
end splitOnce

on queryParam(queryText, paramName)
	set savedDelims to AppleScript's text item delimiters
	set AppleScript's text item delimiters to "&"
	set pairList to text items of queryText
	set AppleScript's text item delimiters to savedDelims
	repeat with pairText in pairList
		set kvSplit to my splitOnce(pairText as text, "=")
		if item 1 of kvSplit is paramName then return my urlDecode(item 2 of kvSplit)
	end repeat
	return ""
end queryParam

-- Kept byte for byte: without "without altering line endings" every LF would come back as CR and a final one would be dropped.
-- A decoded NUL would cut off any shell command it is quoted into, so it comes back as U+0001, a control character that the validators refuse in every field they check.
on urlDecode(theText)
	return do shell script "/usr/bin/python3 -I -c 'import sys,urllib.parse;print(urllib.parse.unquote_plus(sys.argv[1]).replace(chr(0),chr(1)),end=\"\")' " & quoted form of theText without altering line endings
end urlDecode

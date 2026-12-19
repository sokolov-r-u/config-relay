# Config Relay

Config Relay synchronizes device configuration and tracks what each device has applied.

## Language

**Configuration**:
The current desired settings for one or more **Devices**. Each update advances its **Configuration Version** and records when the settings were last updated.

**Configuration Version**:
The revision number of a **Configuration**, used to compare the current desired settings with the revision a **Device** last confirmed applying.

**Device**:
A machine that retrieves **Configurations**, applies them, and reports the result.

**Assignment**:
The link that makes a **Configuration** available to a particular **Device**.

**Applied State**:
The **Configuration Version** a **Device** last confirmed applying for an **Assignment**, together with the time of application.

**Application Failure**:
A failed attempt by a **Device** to apply a specific **Configuration Version** for an **Assignment**, recorded with the time and error details.

**Last Contact**:
The most recent time Config Relay received a request authenticated as a given **Device**.

**Polling Policy**:
The schedule that determines how often a **Device** checks Config Relay for updates in the background. A default policy applies unless the Device has its own policy.

**Polling Window**:
A daily local-time interval inside a **Polling Policy** that uses its own interval. It includes its start time and excludes its end time, and may cross midnight.
